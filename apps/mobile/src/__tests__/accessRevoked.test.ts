import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, PROTOCOL_VERSION, type Envelope } from '@cindy/device-link';
import {
  applyAccessRevokedFrame,
  captureAccessRequestStart,
  markDeviceAccessRevoked,
  isAccessRevokedError,
  withAccessRevokedHandling,
} from '@/device-link/accessRevoked';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import {
  beginPluginResourceRead,
  buildPluginResourceCacheKey,
  clearPluginResultCardCache,
  peekPluginResourceCache,
} from '@/session/pluginResultCardCache';
import type { PendingInteraction, RemoteMessage, RemoteSession } from '@/session/types';

function session(id: string): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: id,
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function message(id: string, sessionId: string): RemoteMessage {
  return {
    id,
    clientId: id,
    sessionId,
    role: 'assistant',
    content: 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function pending(id: string): PendingInteraction {
  return { request: { kind: 'permission', requestId: id } };
}

describe('mobile device-link access revocation', () => {
  beforeEach(() => {
    remoteSessionStore.clear();
    revokedDevicesStore.clearAll();
    clearPluginResultCardCache();
  });

  it('recognizes protocol and desktop IPC revoked errors', () => {
    expect(isAccessRevokedError(new DeviceLinkError('ACCESS_REVOKED', 'revoked'))).toBe(true);
    expect(isAccessRevokedError({ code: 'ACCESS_REVOKED' })).toBe(true);
    expect(isAccessRevokedError(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'))).toBe(true);
    expect(isAccessRevokedError(new DeviceLinkError('REMOTE_DISABLED', 'disabled'))).toBe(false);
  });

  it('marks the device revoked and removes mirrored sessions from link-close(revoked)', async () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    remoteSessionStore.mergeMessages('s1', [message('m1', 's1')]);
    remoteSessionStore.setPendingInteractions('s1', [pending('req-1')]);
    const cardKey = buildPluginResourceCacheKey(1, 'dev-1', 's1', 'call-1', 'plugin-results', 'card', false);
    await beginPluginResourceRead(
      { binding: cardKey, accountGeneration: 1, deviceId: 'dev-1', sessionId: 's1', initialCallId: 'call-1', collectionId: 'plugin-results', kind: 'card', followMailReplacement: false },
      {
        force: false,
        connectionEpoch: 1,
        loader: async () => ({ callId: 'call-1', blocks: [{ id: 'text', primitive: 'markdown', fallbackMarkdown: 'PR #1' }], title: 'GitHub', error: false, pollsPrStatus: true, superseded: false }),
      },
    ).promise;
    expect(peekPluginResourceCache(cardKey)).toBeDefined();

    const env: Envelope = {
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-1',
      payload: { reason: 'revoked' },
    };

    expect(applyAccessRevokedFrame(env)).toBe(true);
    expect(revokedDevicesStore.has('dev-1')).toBe(true);
    expect(remoteSessionStore.getSessions()).toEqual([]);
    expect(remoteSessionStore.getMessages('s1')).toEqual([]);
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);
    expect(peekPluginResourceCache(cardKey)).toBeUndefined();
  });

  it('updates revoked mirror state around guarded operations', async () => {
    await expect(
      withAccessRevokedHandling('dev-1', async () => {
        throw new DeviceLinkError('ACCESS_REVOKED', 'revoked');
      }),
    ).rejects.toThrow('revoked');

    expect(revokedDevicesStore.has('dev-1')).toBe(true);

    await expect(withAccessRevokedHandling('dev-1', vi.fn(async () => 'ok'))).resolves.toBe('ok');
    expect(revokedDevicesStore.has('dev-1')).toBe(false);
  });

  describe('a refusal that may predate the current authorization', () => {
    const refusal = () => new DeviceLinkError('ACCESS_REVOKED', 'revoked');
    const start = (confirm: () => Promise<void>) => {
      let connection = 1;
      let refuse!: () => void;
      const check = vi.fn(confirm);
      const scope = { connection: () => String(connection), confirm: check };
      const request = () => withAccessRevokedHandling('dev-1', () => new Promise<never>((_resolve, reject) => {
        refuse = () => reject(refusal());
      }), scope).catch((error: unknown) => error);
      remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
      return { check, request, reconnect: () => { connection += 1; }, refuse: () => refuse(), scope };
    };

    it('takes effect at once while the connection and the authorization are unchanged', async () => {
      const { check, request, refuse } = start(async () => {});
      const result = request();
      refuse();
      expect(await result).toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(revokedDevicesStore.has('dev-1')).toBe(true);
      expect(check).not.toHaveBeenCalled();
    });

    it('is dropped as a retryable failure once the computer accepts a request on the new connection', async () => {
      const { check, request, reconnect, refuse } = start(async () => {});
      const result = request();
      reconnect();
      refuse();
      expect(await result).toMatchObject({ code: 'NOT_CONNECTED' });
      expect(check).toHaveBeenCalledTimes(1);
      expect(revokedDevicesStore.has('dev-1')).toBe(false);
      expect(remoteSessionStore.getSessions()).toHaveLength(1);
    });

    it.each([
      ['refused again', refusal()], ['left unanswered', new DeviceLinkError('INVOKE_TIMEOUT', 'no reply')],
    ])('takes effect when the check is %s', async (_name, failure) => {
      const { request, reconnect, refuse } = start(async () => { throw failure; });
      const result = request();
      reconnect();
      refuse();
      expect(await result).toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(revokedDevicesStore.has('dev-1')).toBe(true);
      expect(remoteSessionStore.getSessions()).toEqual([]);
    });

    it('is checked after access was revoked and granted again during the request', async () => {
      const { check, request, refuse } = start(async () => {});
      const result = request();
      markDeviceAccessRevoked('dev-1');
      revokedDevicesStore.clearRevoked('dev-1');
      refuse();
      expect(await result).toMatchObject({ code: 'NOT_CONNECTED' });
      expect(check).toHaveBeenCalledTimes(1);
      expect(revokedDevicesStore.has('dev-1')).toBe(false);
    });

    it('keeps a revocation that arrives while the check is running', async () => {
      let accept!: () => void;
      const { request, reconnect, refuse } = start(() => new Promise<void>((resolve) => { accept = resolve; }));
      const result = request();
      reconnect();
      refuse();
      await vi.waitFor(() => expect(accept).toBeDefined());
      markDeviceAccessRevoked('dev-1');
      accept();
      expect(await result).toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(revokedDevicesStore.has('dev-1')).toBe(true);
    });

    it('never lets a check from an earlier connection excuse a later refusal', async () => {
      const accepts: Array<() => void> = [];
      const { check, scope, reconnect } = start(() => new Promise<void>((resolve) => { accepts.push(resolve); }));
      const refusals: Array<() => void> = [];
      const request = () => withAccessRevokedHandling('dev-1', () => new Promise<never>((_resolve, reject) => {
        refusals.push(() => reject(refusal()));
      }), scope).catch((error: unknown) => error);
      const first = request();
      reconnect();
      const second = request();
      refusals[0]();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      reconnect();
      refusals[1]();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      accepts[0]();
      expect(await first).toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(revokedDevicesStore.has('dev-1')).toBe(true);
      accepts[1]();
      expect(await second).toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(revokedDevicesStore.has('dev-1')).toBe(true);
    });

    it('judges a response by when its request started, not by when it is read', async () => {
      const { check, scope, reconnect } = start(async () => {});
      const requestStart = captureAccessRequestStart('dev-1', scope);
      reconnect();
      const result = withAccessRevokedHandling('dev-1', async () => { throw refusal(); }, scope, requestStart);
      await expect(result).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(check).toHaveBeenCalledTimes(1);
      expect(revokedDevicesStore.has('dev-1')).toBe(false);
    });

    it('shares one check between refusals that arrive together', async () => {
      const { check, scope, reconnect } = start(async () => {});
      const refusals: Array<() => void> = [];
      const results = [1, 2, 3].map(() => withAccessRevokedHandling('dev-1', () => new Promise<never>((_resolve, reject) => {
        refusals.push(() => reject(refusal()));
      }), scope).catch((error: unknown) => error));
      reconnect();
      for (const refuse of refusals) refuse();
      await Promise.all(results);
      expect(check).toHaveBeenCalledTimes(1);
    });
  });

  it.each([false, true])('late success cannot clear a newer revocation (initially revoked: %s)', async initiallyRevoked => {
    if (initiallyRevoked) markDeviceAccessRevoked('dev-1');
    let resolve!: (value: string) => void;
    const result = withAccessRevokedHandling('dev-1', () => new Promise<string>(done => { resolve = done; }));
    markDeviceAccessRevoked('dev-1');
    resolve('old success');
    await result;
    expect(revokedDevicesStore.has('dev-1')).toBe(true);
    await withAccessRevokedHandling('dev-2', async () => 'unaffected');
    expect(revokedDevicesStore.has('dev-1')).toBe(true);
    await withAccessRevokedHandling('dev-1', async () => 'new authorization');
    expect(revokedDevicesStore.has('dev-1')).toBe(false);
  });
});

describe('撤权与「设备无响应」熔断的竞态(review P1)', () => {
  it('markDeviceAccessRevoked 清掉该设备的熔断状态与 UI 镜像', async () => {
    const { acquireDeviceSendSlot, settleDeviceSend, unresponsiveDevicesStore } =
      await import('@/device-link/unresponsiveDevicesStore');
    const { markDeviceAccessRevoked, clearDeviceAccessRevoked } =
      await import('@/device-link/accessRevoked');
    const dev = 'revoke-breaker-dev';
    clearDeviceAccessRevoked(dev);
    for (let i = 0; i < 3; i++) {
      const probe = acquireDeviceSendSlot(dev);
      settleDeviceSend(dev, probe, 'timeout');
    }
    expect(unresponsiveDevicesStore.has(dev)).toBe(true);

    markDeviceAccessRevoked(dev);
    expect(unresponsiveDevicesStore.has(dev)).toBe(false);
    clearDeviceAccessRevoked(dev);
  });

  it('已撤权设备的在途超时降级为不定论,不再把熔断重新打开', async () => {
    const { acquireDeviceSendSlot, settleDeviceSend, unresponsiveDevicesStore } =
      await import('@/device-link/unresponsiveDevicesStore');
    const { markDeviceAccessRevoked, clearDeviceAccessRevoked } =
      await import('@/device-link/accessRevoked');
    const dev = 'revoke-race-dev';
    clearDeviceAccessRevoked(dev);
    markDeviceAccessRevoked(dev);
    for (let i = 0; i < 5; i++) {
      const probe = acquireDeviceSendSlot(dev);
      settleDeviceSend(dev, probe, 'timeout');
    }
    expect(unresponsiveDevicesStore.has(dev)).toBe(false);
    clearDeviceAccessRevoked(dev);
  });
});
