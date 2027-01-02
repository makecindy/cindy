import { providerCatalogLinkOpen } from '../providerShareGuestCore';
import { createProviderShareInsightsReader } from '../providerShareInsights';
import {
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  PROVIDER_GROUP_CHANGED_CHANNEL, providerShareGuestPeer, PROVIDER_SHARE_RELAY_CAPABILITY,
  type DeviceLinkClient, type ProviderShareGroupState,
} from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ access: null as null | { shareId: string; memberId: string; providerId: string } }));

vi.mock('electron-store', () => ({ default: class {} }));
vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/cindy-test/app', getPath: () => '/tmp/cindy-test', getVersion: () => '0.0.0-test' },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() }),
}));
vi.mock('../settings-store.desktop', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../settings-store.desktop')>()),
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, keepAwake: false, revokedControllers: [], disabledControlDeviceIds: [] }),
}));

import {
  __testing,
  abortProviderShareSessions,
  dropAllControllers,
  handleControllerOffline,
  invalidateSharedProviderCatalogCache,
  notifyProviderShareCatalogChanged,
  providerShareActiveControllers,
  revalidateRemoteModelAccess,
  revokeProviderShareControllers,
  runInvoke,
  setProviderGroupRemoteHandler,
  setProviderShareAccess,
  setRemoteAgentHandler,
  setRemoteSubscriptionPoolQuotaReader,
  setRemoteClaudeSubscriptionUsageReader,
} from '../dispatch.desktop';
import { createInboundDispatch } from '../dispatch';
import { readLegacySubscriptionQuota } from '../../subscription-accounts/legacyQuota';
import { canRetrySharedTaskRecovery, sharedTaskFailureReason } from '../../../shared/sharedTaskRecovery';
import * as realBroadcastTap from '../broadcast-tap';
import { hasBroadcastTapListener, tapWindowBroadcast } from '../broadcast-tap';
import { createBroadcastTap } from '../broadcastTapCore';
import { MAX_SHARED_TASK_TOPICS } from '../sharedTaskDispatch';
import { setRemoteBotSessionLookup } from '../remoteBotSessionBoundary';
import { RECOVERY_CHECKPOINT_MARKER } from '../../maker-ipc/recoveryCoordinator';
import { TASK_TAG_CHANNEL } from '../../localDb/ipc/taskTagService';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../shared/controlledModelCatalog';

const GUEST = providerShareGuestPeer('share-1', 'member-1', 'laptop');
const ACCESS = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };

function fakeClient() {
  return {
    sendLinkAccept: vi.fn(),
    closeLink: vi.fn(),
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    getReliableSendQueueDepth: () => 0,
    getStatus: () => 'online',
    sendInvokeResult: vi.fn(),
    sendPush: vi.fn(),
  } as unknown as DeviceLinkClient & {
    sendLinkAccept: ReturnType<typeof vi.fn>; closeLink: ReturnType<typeof vi.fn>; sendPush: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  __testing.reset();
  state.access = null;
  setProviderShareAccess({ guestAccess: () => state.access, ensureKnown: async () => undefined, hasShares: () => false });
});
afterEach(() => {
  setRemoteSubscriptionPoolQuotaReader(null);
  setRemoteClaudeSubscriptionUsageReader(null);
  __testing.reset();
  setProviderShareAccess(null);
});

describe('legacy controller quota compatibility', () => {
  it.each([
    ['maker:usage:claude-subscription', []],
    ['maker:usage:account', ['codex']],
    ['maker:usage:codex-rate-limits', []],
  ])('answers %s using the available pooled account', async (channel, args) => {
    const { __testing: registry } = await import('../invoke-registry');
    const now = Date.now();
    const window = { usedPercent: 12, windowMinutes: 300, resetsAt: now / 1000 + 3600 };
    const bucket = { limitId: 'codex', limitName: null, updatedAt: now, primary: window, secondary: null };
    const read = vi.fn(async () => ({
      claudeUsage: { updatedAt: now, fiveHour: { utilization: 12, resetsAt: window.resetsAt }, sevenDay: null, scoped: [] },
      codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket },
    }));
    registry.register(channel, async () => ({ primary: { usedPercent: 100 } }));
    setRemoteClaudeSubscriptionUsageReader(async () => ({ fiveHour: { utilization: 100 } }));
    setRemoteSubscriptionPoolQuotaReader((name, values) => readLegacySubscriptionQuota(read, name, values));
    try {
      const reply = await runInvoke('same-account-controller', { channel, args });
      expect(reply).toMatchObject({ ok: true, result: channel.includes('claude-subscription')
        ? { fiveHour: { utilization: 12 } }
        : channel.includes('codex-rate-limits')
          ? { rateLimits: { primary: { usedPercent: 12 } }, resetOffer: null }
          : { primary: { usedPercent: 12 } } });
      state.access = ACCESS;
      read.mockClear();
      await expect(runInvoke(GUEST, { channel, args })).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
      expect(read).not.toHaveBeenCalled();
    } finally {
      registry.reset();
    }
  });
});

describe('provider share Worker project boundary', () => {
  it('does not inherit the same-account Worker project context channel', async () => {
    state.access = ACCESS;
    await expect(runInvoke(GUEST, { channel: 'maker:worker:project-context', args: ['lead'] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
  });
});

describe('task PR reference listing', () => {
  it('serves same-account controllers only listable tasks and denies provider share guests', async () => {
    const { __testing: registry } = await import('../invoke-registry');
    const channel = 'git-context:pr-refs:list-all';
    const refs = [{ id: 'r1', sessionId: 'task' }, { id: 'r2', sessionId: 'background' }];
    const list = vi.fn(async () => refs);
    registry.register(channel, list);
    setRemoteBotSessionLookup(async (id) => id === 'task' ? 'ordinary' : 'background');
    try {
      await expect(runInvoke('same-account-controller', { channel, args: [] }))
        .resolves.toEqual({ ok: true, result: [refs[0]] });
      expect(list).toHaveBeenCalledTimes(1);
      state.access = ACCESS;
      list.mockClear();
      await expect(runInvoke(GUEST, { channel, args: [] }))
        .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
      expect(list).not.toHaveBeenCalled();
    } finally {
      setRemoteBotSessionLookup(null);
      registry.reset();
    }
  });
});

describe('provider share link admission', () => {
  it('accepts an admitted guest that declares the capability, as a background link only', () => {
    state.access = ACCESS;
    const client = fakeClient();
    __testing.setActiveClient(client);
    __testing.handleLinkOpen(client, GUEST, 'req-1', { capabilities: [
      PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
    ] } as never, 0, true);
    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(client.sendLinkAccept.mock.calls[0][2].capabilities).toContain(PROVIDER_SHARE_RELAY_CAPABILITY);
    expect(client.closeLink).not.toHaveBeenCalled();
    expect(__testing.getActiveControllers()).toEqual([]);
    __testing.handleLinkOpen(client, 'owner-pc', 'owner-open', { capabilities: [
      DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
    ] } as never);
    for (const channel of ['maker:model-catalog:changed', PROVIDER_GROUP_CHANGED_CHANNEL]) {
      tapWindowBroadcast(channel, { refreshProviders: true });
    }
    expect(client.sendPush.mock.calls.map(([peer, channel, payload]) => [peer, channel, payload])).toEqual([
      ['owner-pc', 'maker:model-catalog:changed', {}],
      ['owner-pc', PROVIDER_GROUP_CHANGED_CHANNEL, {}],
    ]);
  });

  it('logs why a guest is refused, at most once a minute per reason', async () => {
    warn.mockClear();
    setProviderShareAccess({
      guestAccess: () => null, ensureKnown: async () => undefined, hasShares: () => true,
      denial: () => 'provider-not-remote',
    });
    await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] });
    await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] });
    const refusals = warn.mock.calls.filter(([line]) => String(line).startsWith('provider-share guest refused'));
    expect(refusals).toHaveLength(1);
    expect(String(refusals[0][0])).toContain('invoke maker:provider:list');
    expect(String(refusals[0][0])).toContain('provider-not-remote');
  });

  it('admits the catalog reader handshake only for the current share member', () => {
    const client = fakeClient();
    const open = providerCatalogLinkOpen('fixture');
    __testing.handleLinkOpen(client, GUEST, 'unknown', open, 0, true);
    expect(client.closeLink).toHaveBeenCalledWith(GUEST, 'user', 'inbound');
    expect(client.sendLinkAccept).not.toHaveBeenCalled();
    state.access = ACCESS;
    __testing.handleLinkOpen(client, GUEST, 'approved', open, 0, true);
    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(client.sendLinkAccept).toHaveBeenCalledWith(GUEST, 'approved', expect.objectContaining({
      capabilities: expect.arrayContaining([PROVIDER_SHARE_RELAY_CAPABILITY]),
    }));
  });

  it('refuses guests without access with user close and without capability with revoked close', () => {
    const client = fakeClient();
    __testing.handleLinkOpen(client, GUEST, 'req-1', { capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } as never, 0, true);
    state.access = ACCESS;
    __testing.handleLinkOpen(client, GUEST, 'req-2', { capabilities: [] } as never, 0, true);
    expect(client.sendLinkAccept).not.toHaveBeenCalled();
    expect(client.closeLink).toHaveBeenCalledTimes(2);
    expect(client.closeLink).toHaveBeenNthCalledWith(1, GUEST, 'user', 'inbound');
    expect(client.closeLink).toHaveBeenNthCalledWith(2, GUEST, 'revoked', 'inbound');
  });

  it('closes a stale accepted guest link after an ACCESS_REVOKED admission refusal, but not on transient readiness denials', async () => {
    let denial: string | null = null;
    setProviderShareAccess({
      guestAccess: () => state.access,
      denial: () => denial,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    const client = fakeClient();
    __testing.setActiveClient(client);
    state.access = ACCESS;
    __testing.handleLinkOpen(client, GUEST, 'open-1', { capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } as never, 0, true);
    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);

    state.access = null;
    denial = 'snapshot-not-loaded';
    await __testing.handleInvoke(client, GUEST, 'inv-pending', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
    expect(client.closeLink).not.toHaveBeenCalled();

    denial = 'delegation-expired';
    await __testing.handleInvoke(client, GUEST, 'inv-expired', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toEqual({
      ok: false,
      error: { code: 'ACCESS_REVOKED', message: 'provider share is not available' },
    });
    expect(client.closeLink).toHaveBeenCalledExactlyOnceWith(GUEST, 'user', 'inbound');
  });
});

describe('provider share invoke', () => {
  it.each([
    [{ statusCode: 401 }, 'ACCESS_DENIED'],
    [{ status: 403 }, 'ACCESS_DENIED'],
    [{ statusCode: 404 }, 'ACCESS_DENIED'],
    [{ code: 'PERMISSION_DENIED', statusCode: 503 }, 'ACCESS_DENIED'],
    [{ code: 'NOT_FOUND' }, 'ACCESS_DENIED'],
    [{ statusCode: 400 }, 'INVALID'],
    [{ statusCode: 429 }, 'RATE_LIMITED'],
    [{ statusCode: 503 }, 'UNAVAILABLE'],
  ] as const)('keeps handler failure %j as a bounded %s response', async (metadata, expected) => {
    state.access = ACCESS;
    const handle = vi.fn(async () => { throw Object.assign(new Error('owner-private-details'), metadata); });
    setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    const response = await runInvoke(GUEST, { channel: 'maker:remote-agent:v1', args: [{ op: 'delegate', action: 'grant' }] });
    expect(response).toMatchObject({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining(`[REMOTE_AGENT_${expected}]`) } });
    expect(JSON.stringify(response)).not.toContain('owner-private-details');
    if (expected === 'ACCESS_DENIED' && !response.ok) {
      expect(sharedTaskFailureReason(Object.assign(new Error(response.error.message), { code: response.error.code }))).toBe('denied');
    }
  });

  it.each([
    { thrown: '[REMOTE_AGENT_INVALID] delegation is not active', expectedCode: 'REMOTE_AGENT_INVALID' },
    { thrown: '[REMOTE_AGENT_ACCOUNT_CHANGED] owner account changed', expectedCode: 'REMOTE_AGENT_ACCOUNT_CHANGED' },
  ])('preserves explicit bracketed error $expectedCode and logs sanitized delegate refusal', async ({ thrown, expectedCode }) => {
    state.access = ACCESS;
    warn.mockClear();
    const handle = vi.fn(async () => { throw new Error(thrown); });
    setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    const response = await runInvoke(GUEST, { channel: 'maker:remote-agent:v1', args: [{ op: 'delegate', action: 'grant' }] });
    expect(response).toEqual({ ok: false, error: { code: 'IPC_ERROR', message: thrown } });
    expect(warn).toHaveBeenCalledWith('remote agent handler failed', expect.objectContaining({
      op: 'delegate',
      action: 'grant',
      wireCode: expectedCode,
    }));
  });

  it.each(['snapshot-not-loaded', 'member-cleanup-pending'])('keeps %s pending at admission and after the handler', async (denial) => {
    setProviderShareAccess({ guestAccess: () => state.access, denial: () => denial,
      ensureKnown: async () => undefined, hasShares: () => true });
    const handle = vi.fn(async () => {
      state.access = null;
      return { secret: 'owner-private-result' };
    });
    setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    const client = fakeClient(); __testing.setActiveClient(client);
    const payload = { channel: 'maker:remote-agent:v1', args: [{ op: 'direct-locate', sessionId: 'task' }] };
    await __testing.handleInvoke(client, GUEST, 'pending-admission', payload);
    expect(handle).not.toHaveBeenCalled();
    const admission = vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2];
    state.access = ACCESS;
    const late = await runInvoke(GUEST, { ...payload, args: [{ op: 'allocate', sessionId: 'task' }] });
    expect(handle).toHaveBeenCalledTimes(1);
    for (const result of [admission, late]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[SHARED_TASK_RECOVERY_authorization]') } });
      if (!result || result.ok) throw new Error('expected a failed dispatch response');
      const error = Object.assign(new Error(result.error.message), { code: result.error.code });
      expect(sharedTaskFailureReason(error)).toBe('authorization');
      expect(canRetrySharedTaskRecovery(error)).toBe(false);
      expect(JSON.stringify(result)).not.toContain(denial);
      expect(JSON.stringify(result)).not.toContain('owner-private-result');
    }
  });

  it('revalidates pending outbox results and replaces them with definitive revocation', async () => {
    let denial = 'member-cleanup-pending';
    setProviderShareAccess({ guestAccess: () => state.access, denial: () => denial,
      ensureKnown: async () => undefined, hasShares: () => true });
    const client = fakeClient(); __testing.setActiveClient(client);
    vi.mocked(client.sendInvokeResult).mockImplementationOnce(() => { throw new Error('temporary backpressure'); });
    __testing.sendInvokeResultSafe(client, GUEST, 'pending-outbox', { ok: true, result: { secret: true } },
      'maker:remote-agent:v1', [{ op: 'direct-locate', sessionId: 'task' }]);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    expect(vi.mocked(client.sendInvokeResult).mock.calls[0][2]).toMatchObject({
      ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[SHARED_TASK_RECOVERY_authorization]') },
    });
    denial = 'member-not-active';
    __testing.flushRemoteInvokeResultOutbox(GUEST);
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toEqual({
      ok: false, error: { code: 'ACCESS_REVOKED', message: 'provider share is not available' },
    });
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });

  it.each([
    ['maker:remote-resources:get', { ref: { collectionId: 'plugins', kind: 'plugin', id: 'jira' } }],
    ['maker:remote-resources:invoke', { collectionId: 'plugins', actionId: 'management:snapshot' }],
  ])('refuses plugin details to a share guest: %s', async (channel, request) => {
    state.access = ACCESS;
    await expect(runInvoke(GUEST, { channel, args: [request] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
  });
  it('allows only the remote agent and the filtered provider list', async () => {
    state.access = ACCESS;
    await expect(runInvoke(GUEST, { channel: 'maker:model-catalog:read', args: [{ op: 'locations' }] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    const handle = vi.fn(async () => ({ ok: true }));
    setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    await expect(runInvoke(GUEST, { channel: 'local-db:sessions:list', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    await expect(runInvoke(GUEST, { channel: 'device-link:subscribe', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    await expect(runInvoke(GUEST, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] }))
      .resolves.toEqual({ ok: true, result: { ok: true } });
    expect(handle).toHaveBeenCalledWith(GUEST, { op: 'caps' });
    expect(__testing.handleSubscriptionFrame(GUEST, { channel: 'device-link:subscribe', args: [] }))
      .toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
  });

  it('lets only the owner\'s own guest register an Agent-Net key and never turns a link failure into a refusal', async () => {
    const request = { version: 1, signingKey: 'unit-signing', transportKey: 'unit-transport' };
    const payload = { channel: 'provider-share:agent-net-link:v1', args: [request] };
    const route = { route: { server: 'https://agent-net.example.test' } };
    const agentNetLink = vi.fn(async (): Promise<unknown> => route);
    let catalog: typeof ACCESS | null = null;
    state.access = ACCESS;
    setProviderShareAccess({ guestAccess: () => state.access, catalogGuestAccess: () => catalog, agentNetLink,
      ensureKnown: async () => undefined, hasShares: () => true });
    await expect(runInvoke(GUEST, payload)).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(agentNetLink).not.toHaveBeenCalled();
    catalog = ACCESS;
    await expect(runInvoke(GUEST, payload)).resolves.toEqual({ ok: true, result: route });
    expect(agentNetLink).toHaveBeenCalledWith(GUEST, request);
    agentNetLink.mockRejectedValueOnce(new Error('service down'));
    await expect(runInvoke(GUEST, payload)).resolves.toEqual({ ok: true, result: { unavailable: 'link-failed' } });
    agentNetLink.mockImplementationOnce(async () => { state.access = null; return route; });
    const late = await runInvoke(GUEST, payload);
    expect(late).toMatchObject({ ok: false });
    expect(JSON.stringify(late)).not.toContain('agent-net.example.test');
  });

  it('refuses everything once access is gone, including results already computed', async () => {
    state.access = ACCESS;
    const handle = vi.fn(async () => {
      state.access = null;
      return { secret: true };
    });
    setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    await expect(runInvoke(GUEST, { channel: 'maker:remote-agent:v1', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    await expect(runInvoke(GUEST, { channel: 'maker:remote-agent:v1', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('answers the picker reads narrowed to the shared provider', async () => {
    state.access = ACCESS;
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({
      dataOwnerId: 'owner-1',
      ownerGeneration: 1,
      providers: [
        { id: 'anthropic', name: 'Anthropic', agents: ['claude-code'], remoteInvocationEnabled: true, models: { 'claude-code': [{ id: 'claude-opus-5-5' }] } },
        { id: 'openai', name: 'OpenAI', agents: ['codex'], remoteInvocationEnabled: true, models: { codex: [{ id: 'gpt-5.5' }] } },
      ],
    }));
    registry.register('maker:get-capabilities', async () => ({
      availableModels: [{ id: 'claude-opus-5-5' }, { id: 'claude-opus-5-5[1m]' }, { id: 'claude-sonnet-5' }, { id: 'gpt-5.5' }],
      permissionModes: [{ id: 'default' }],
    }));
    registry.register('maker:list-available-agents', async () => ['claude-code', 'codex', 'pi']);
    registry.register('maker:agent:status', async () => ({
      binaryReady: true, binaryPath: '/Users/alice/bin/claude', authReady: true, identity: 'alice@corp.com',
    }));
    try {
      await expect(runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['claude-code'] })).resolves.toEqual({
        ok: true,
        result: { availableModels: [{ id: 'claude-opus-5-5' }], permissionModes: [{ id: 'default' }],
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } },
      });
      await expect(runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['codex'] }))
        .resolves.toMatchObject({ ok: true, result: { availableModels: [] } });
      await expect(runInvoke(GUEST, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toEqual({ ok: true, result: ['claude-code'] });
      await expect(runInvoke(GUEST, { channel: 'maker:agent:status', args: ['claude-code'] }))
        .resolves.toEqual({ ok: true, result: { binaryReady: true,
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(runInvoke(GUEST, { channel: 'maker:agent:status', args: ['codex'] }))
        .resolves.toEqual({ ok: true, result: { binaryReady: false,
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['../x'] }))
        .resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('INVALID_PARAMS') } });
      registry.register('maker:provider:list', async () => {
        throw new Error('[MODEL_VISIBILITY_NOT_READY] later');
      });
      await expect(runInvoke(GUEST, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toMatchObject({ ok: false });
    } finally {
      registry.reset();
    }
  });

  it('projects the provider list down to the shared provider', () => {
    const projected = __testing.projectProviderListForShare({
      dataOwnerId: 'owner-membership-1',
      ownerGeneration: 3,
      providers: [
        { id: 'anthropic', remoteInvocationEnabled: true },
        { id: 'openai', remoteInvocationEnabled: true },
        { id: 'xd', remoteInvocationEnabled: false },
      ],
      modelVisibilityOverrides: { 'claude-code:anthropic:opus': false, 'codex:openai:gpt': false },
      providerOrder: ['xd', 'openai', 'anthropic'],
    }, 'anthropic') as { providers: Array<{ id: string }>; modelVisibilityOverrides: Record<string, boolean>; providerOrder: string[] };
    expect(projected.providers.map((provider) => provider.id)).toEqual(['anthropic']);
    expect(projected.modelVisibilityOverrides).toEqual({});
    expect(projected.providerOrder).toEqual(['anthropic']);
    expect(Object.keys(projected).sort()).toEqual(['modelVisibilityOverrides', 'providerOrder', 'providers']);
    expect((__testing.projectProviderListForShare({
      providers: [{ id: 'anthropic', remoteInvocationEnabled: false }],
    }, 'anthropic') as { providers: unknown[] }).providers).toEqual([]);
  });

  it('returns only each member’s allowed models through the real picker read', async () => {
    const second = providerShareGuestPeer('share-1', 'member-2', 'laptop');
    setProviderShareAccess({
      guestAccess: (src) => ({ ...ACCESS, memberId: src === GUEST ? 'member-1' : 'member-2' }),
      ensureKnown: async () => undefined, hasShares: () => true,
      modelAllowed: (src, _provider, model) => model === (src === GUEST ? 'small' : 'large'),
    });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({ providers: [{
      id: 'anthropic', remoteInvocationEnabled: true,
      models: { 'claude-code': [{ id: 'small' }, { id: 'large' }] },
      evaluationModels: [{ id: 'small', mode: 'evaluation' }, { id: 'large', mode: 'rerank' }],
    }] }));
    try {
      for (const [src, model] of [[GUEST, 'small'], [second, 'large']]) {
        await expect(runInvoke(src, { channel: 'maker:provider:list', args: [] })).resolves.toMatchObject({
          ok: true, result: { providers: [{ models: { 'claude-code': [{ id: model }] }, evaluationModels: [{ id: model }] }] },
        });
      }
    } finally { registry.reset(); }
  });

  it('keeps shared provider catalogs independent of host local model visibility while preserving same-account filtering', async () => {
    setProviderShareAccess({
      guestAccess: (src) => (src === GUEST ? ACCESS : null),
      ensureKnown: async () => undefined,
      hasShares: () => true,
      modelAllowed: () => true,
      hasExplicitModelSelection: () => false,
    });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({
      providers: [{
        id: 'anthropic',
        agents: ['claude-code'],
        remoteInvocationEnabled: true,
        models: {
          'claude-code': [
            { id: 'claude-sonnet-4-6', defaultEnabled: true },
            { id: 'claude-opus-4-6' },
            { id: 'claude-legacy', defaultEnabled: false },
            { id: 'claude-disabled', disabled: true },
            { id: 'claude-paid', availability: 'requires_payment' },
          ],
        },
        imageModels: [
          { id: 'img-default' },
          { id: 'img-legacy', defaultEnabled: false },
          { id: 'img-disabled', disabled: true },
        ],
      }],
      modelVisibilityOverrides: {
        'claude-code:anthropic:claude-sonnet-4-6': false,
        'claude-code:anthropic:claude-legacy': true,
        'claude-code:anthropic:img-default': false,
      },
    }));
    registry.register('maker:get-capabilities', async () => ({
      availableModels: [
        { id: 'claude-sonnet-4-6' },
        { id: 'claude-opus-4-6' },
        { id: 'claude-legacy' },
        { id: 'claude-disabled' },
      ],
    }));
    try {
      const guestList = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] }) as {
        ok: true;
        result: {
          providers: Array<{ models: Record<string, Array<{ id: string }>>; imageModels: Array<{ id: string }> }>;
          modelVisibilityOverrides: Record<string, boolean>;
        };
      };
      expect(guestList.ok).toBe(true);
      expect(guestList.result.providers[0].models['claude-code'].map((m) => m.id)).toEqual([
        'claude-sonnet-4-6',
        'claude-opus-4-6',
      ]);
      expect(guestList.result.providers[0].imageModels.map((m) => m.id)).toEqual(['img-default']);
      expect(guestList.result.modelVisibilityOverrides).toEqual({});

      const guestCaps = await runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['claude-code'] }) as {
        ok: true;
        result: { availableModels: Array<{ id: string }> };
      };
      expect(guestCaps.ok).toBe(true);
      expect(guestCaps.result.availableModels.map((m) => m.id)).toEqual([
        'claude-sonnet-4-6',
        'claude-opus-4-6',
      ]);

      const ownList = await runInvoke('same-account-mac', { channel: 'maker:provider:list', args: [] }) as {
        ok: true;
        result: {
          providers: Array<{ models: Record<string, Array<{ id: string }>>; imageModels: Array<{ id: string }> }>;
          modelVisibilityOverrides: Record<string, boolean>;
        };
      };
      expect(ownList.ok).toBe(true);
      expect(ownList.result.providers[0].models['claude-code'].map((m) => m.id)).toEqual([
        'claude-opus-4-6',
        'claude-legacy',
        'claude-disabled',
      ]);
      expect(ownList.result.providers[0].imageModels.map((m) => m.id)).toEqual(['img-disabled']);
      expect(ownList.result.modelVisibilityOverrides).toMatchObject({
        'claude-code:anthropic:claude-sonnet-4-6': false,
        'claude-code:anthropic:claude-legacy': true,
        'claude-code:anthropic:img-default': false,
      });
    } finally { registry.reset(); }
  });

  it('includes defaultEnabled false models and marks them visible when explicitly selected for the share', async () => {
    const allowedIds = new Set(['claude-legacy', 'claude-disabled', 'claude-paid', 'img-legacy']);
    setProviderShareAccess({
      guestAccess: (src) => (src === GUEST ? ACCESS : null),
      ensureKnown: async () => undefined,
      hasShares: () => true,
      modelAllowed: (_src, _provider, model) => allowedIds.has(model),
      hasExplicitModelSelection: () => true,
    });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({
      providers: [{
        id: 'anthropic',
        agents: ['claude-code'],
        remoteInvocationEnabled: true,
        models: {
          'claude-code': [
            { id: 'claude-sonnet-4-6', defaultEnabled: true },
            { id: 'claude-legacy', defaultEnabled: false },
            { id: 'claude-disabled', disabled: true, defaultEnabled: false },
            { id: 'claude-paid', availability: 'requires_payment', defaultEnabled: false },
          ],
        },
        imageModels: [
          { id: 'img-legacy', defaultEnabled: false },
        ],
      }],
      modelVisibilityOverrides: {
        'claude-code:anthropic:claude-legacy': false,
      },
    }));
    registry.register('maker:get-capabilities', async () => ({
      availableModels: [
        { id: 'claude-sonnet-4-6' },
        { id: 'claude-legacy' },
        { id: 'claude-disabled' },
      ],
    }));
    try {
      const guestList = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] }) as {
        ok: true;
        result: {
          providers: Array<{ models: Record<string, Array<{ id: string }>>; imageModels: Array<{ id: string }> }>;
          modelVisibilityOverrides: Record<string, boolean>;
        };
      };
      expect(guestList.ok).toBe(true);
      expect(guestList.result.providers[0].models['claude-code'].map((m) => m.id)).toEqual(['claude-legacy']);
      expect(guestList.result.providers[0].imageModels.map((m) => m.id)).toEqual(['img-legacy']);
      expect(guestList.result.modelVisibilityOverrides).toEqual({
        'claude-code:anthropic:claude-legacy': true,
        'claude-code:anthropic:img-legacy': true,
      });

      const guestCaps = await runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['claude-code'] }) as {
        ok: true;
        result: { availableModels: Array<{ id: string }> };
      };
      expect(guestCaps.ok).toBe(true);
      expect(guestCaps.result.availableModels.map((m) => m.id)).toEqual(['claude-legacy']);
    } finally { registry.reset(); }
  });

  it('projects plugin engine reads down to the shared shareSupported engine, strips reportsUsage, and filters models', async () => {
    const engineId = 'acp-plugin:dsh-acp:dsh';
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    const listEngines = vi.fn(async () => [
      {
        key: 'dsh-acp:dsh',
        providerId: engineId,
        ghostId: 'dsh-acp',
        harnessId: 'dsh',
        name: 'DeepSeek Harness',
        availability: { state: 'available' },
        reportsUsage: true,
        remoteUse: { supported: true, shareSupported: true, enabled: true },
        models: [
          { id: 'deepseek-v4', displayName: 'DeepSeek V4' },
          { id: 'deepseek-v4-lite', displayName: 'DeepSeek V4 Lite', speeds: ['standard', 'fast'] },
        ],
        permissionModes: [{ id: 'default', displayName: 'Default' }],
        defaultPermissionMode: 'default',
      },
      {
        key: 'other:other',
        providerId: 'acp-plugin:other:other',
        ghostId: 'other',
        harnessId: 'other',
        name: 'Other Engine',
        availability: { state: 'available' },
        remoteUse: { supported: true, shareSupported: true, enabled: true },
        models: [{ id: 'other-model', displayName: 'Other' }],
        permissionModes: [],
        defaultPermissionMode: 'default',
      },
    ]);
    const refreshEngines = vi.fn(async () => null);
    registry.register('maker:list-plugin-engines', listEngines);
    registry.register('maker:refresh-plugin-engines', refreshEngines);
    try {
      state.access = ACCESS;
      await expect(runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] }))
        .resolves.toEqual({ ok: true, result: [] });
      expect(listEngines).not.toHaveBeenCalled();

      let allowedModel: string | null = 'deepseek-v4-lite';
      const refreshPluginEngine = vi.fn();
      setProviderShareAccess({
        guestAccess: () => ({ shareId: 'share-1', memberId: 'member-1', providerId: engineId }),
        ensureKnown: async () => undefined,
        hasShares: () => true,
        modelAllowed: (_src, provider, model) => provider === engineId && allowedModel !== null && model === allowedModel,
        refreshPluginEngine,
      });
      await expect(runInvoke(GUEST, { channel: 'maker:refresh-plugin-engines', args: [] }))
        .resolves.toEqual({ ok: true, result: undefined });
      expect(refreshPluginEngine).toHaveBeenCalledWith(engineId);
      expect(refreshEngines).not.toHaveBeenCalled();

      const res = await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] });
      expect(res).toMatchObject({
        ok: true,
        result: [{
          providerId: engineId,
          name: 'DeepSeek Harness',
          models: [{ id: 'deepseek-v4-lite', displayName: 'DeepSeek V4 Lite' }],
          defaultModelAllowed: false,
        }],
      });
      expect((res as { result: Array<Record<string, unknown>> }).result[0]).not.toHaveProperty('reportsUsage');
      expect((res as { result: Array<Record<string, unknown>> }).result[0]).not.toHaveProperty('models.0.speeds');

      allowedModel = null;
      const emptyRes = await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] });
      expect(emptyRes).toMatchObject({
        ok: true,
        result: [{
          providerId: engineId,
          models: [],
          defaultModelAllowed: false,
        }],
      });

      const separateId = 'acp-plugin:dsh-acp:dsh~abcd1234';
      const siblingId = 'acp-plugin:dsh-acp:dsh~ef56gh78';
      let separateName = 'DeepSeek Harness · Alice Smith';
      listEngines.mockImplementation(async () => [
        {
          key: 'dsh-acp:dsh',
          providerId: engineId,
          ghostId: 'dsh-acp',
          harnessId: 'dsh',
          name: 'DeepSeek Harness',
          availability: { state: 'available' },
          reportsUsage: true,
          remoteUse: { supported: true, shareSupported: true, enabled: true },
          models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
          permissionModes: [],
          defaultPermissionMode: 'default',
        },
        {
          key: 'dsh-acp:dsh~abcd1234',
          providerId: separateId,
          ghostId: 'dsh-acp',
          harnessId: 'dsh',
          accountProviderOf: 'dsh-acp:dsh',
          name: separateName,
          availability: { state: 'available' },
          reportsUsage: true,
          remoteUse: { supported: true, shareSupported: true, enabled: true },
          models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
          permissionModes: [],
          defaultPermissionMode: 'default',
        },
        {
          key: 'dsh-acp:dsh~ef56gh78',
          providerId: siblingId,
          ghostId: 'dsh-acp',
          harnessId: 'dsh',
          accountProviderOf: 'dsh-acp:dsh',
          name: 'DeepSeek Harness · Bob Jones',
          availability: { state: 'available' },
          remoteUse: { supported: true, shareSupported: true, enabled: true },
          models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
          permissionModes: [],
          defaultPermissionMode: 'default',
        },
      ]);
      setProviderShareAccess({
        guestAccess: () => ({ shareId: 'share-1', memberId: 'member-1', providerId: separateId }),
        ensureKnown: async () => undefined,
        hasShares: () => true,
        modelAllowed: () => true,
        pluginEngineIdentities: (id) => (id === separateId ? ['Alice Smith'] : []),
      });
      const separateRes = await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] });
      expect(separateRes).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'DeepSeek Harness' }],
      });
      expect(JSON.stringify(separateRes)).not.toContain('Alice');
      expect(JSON.stringify(separateRes)).not.toContain('Bob');

      separateName = 'Work Gemini';
      const customRes = await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] });
      expect(customRes).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Work Gemini' }],
      });

      separateName = 'Work - Alice Smith';
      const namedRes = await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] });
      expect(namedRes).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Work' }],
      });

      let customName = false;
      setProviderShareAccess({
        guestAccess: () => ({ shareId: 'share-1', memberId: 'member-1', providerId: separateId }),
        ensureKnown: async () => undefined,
        hasShares: () => true,
        modelAllowed: () => true,
        pluginEngineIdentities: () => [],
        isPluginEngineCustomName: () => customName,
      });
      separateName = 'Team · EU';
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Team' }],
      });
      customName = true;
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Team · EU' }],
      });
      customName = false;
      separateName = 'Work /home/sample/private';
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Work' }],
      });
      separateName = 'Antigravity · Alice Smith';
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Antigravity' }],
      });
      separateName = 'Demo Engine · Alice Smith';
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'Demo Engine' }],
      });

      let identityReads = 0;
      separateName = 'DeepSeek Harness · Alice Smith';
      setProviderShareAccess({
        guestAccess: () => ({ shareId: 'share-1', memberId: 'member-1', providerId: separateId }),
        ensureKnown: async () => undefined,
        hasShares: () => true,
        modelAllowed: () => true,
        pluginEngineIdentities: () => (++identityReads === 1 ? ['Alice Smith'] : []),
      });
      expect(await runInvoke(GUEST, { channel: 'maker:list-plugin-engines', args: [] })).toMatchObject({
        ok: true,
        result: [{ providerId: separateId, name: 'DeepSeek Harness' }],
      });
    } finally {
      registry.reset();
    }
  });

  it('never hands the sharer account identity to the guest', () => {
    const projected = __testing.projectProviderListForShare({
      providers: [{
        id: 'openai-2', name: 'OpenAI · alice@corp.com', remoteInvocationEnabled: true,
        openAiAccount: { source: 'oauth', identity: 'alice@corp.com' },
        subscriptionAccount: { source: 'local', identity: 'alice@corp.com' },
      }],
    }, 'openai-2') as { providers: Array<Record<string, unknown>> };
    expect(projected.providers[0]).toEqual({ id: 'openai-2', name: 'OpenAI', remoteInvocationEnabled: true });
    expect(JSON.stringify(projected)).not.toContain('alice@corp.com');
  });

  it('never shows the guest which computers are in a provider group', () => {
    const projected = __testing.projectProviderListForShare({
      providers: [{
        id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true,
        group: { strategy: 'expiring', autoSwitch: true, members: [{ key: 'device:mini:a', kind: 'device', agentDeviceId: 'mini', providerId: 'a', label: 'Mini' }] },
      }],
    }, 'anthropic') as { providers: Array<Record<string, unknown>> };
    expect(projected.providers[0]).not.toHaveProperty('group');
    expect(JSON.stringify(projected)).not.toContain('Mini');
  });

  it('tells the guest only how many computers the group has', () => {
    const sharedGroupSize = vi.fn((providerId: string) => (providerId === 'anthropic' ? 3 : null));
    setProviderGroupRemoteHandler({ handle: vi.fn(), decorateProviderList: (result) => result, sharedGroupSize });
    const projected = __testing.projectProviderListForShare({
      providers: [{
        id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true, groupSize: 99,
        group: { strategy: 'expiring', autoSwitch: true, members: [{ key: 'device:mini:a', kind: 'device', agentDeviceId: 'mini', providerId: 'a', label: 'Mini' }] },
      }],
    }, 'anthropic') as { providers: Array<Record<string, unknown>> };
    expect(projected.providers[0]).toEqual({ id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true, groupSize: 3 });
    expect(sharedGroupSize).toHaveBeenCalledWith('anthropic');

    const ungrouped = __testing.projectProviderListForShare({
      providers: [{ id: 'openai', name: 'OpenAI', remoteInvocationEnabled: true, groupSize: 2 }],
    }, 'openai') as { providers: Array<Record<string, unknown>> };
    expect(ungrouped.providers[0]).not.toHaveProperty('groupSize');
  });

  it('tells the guest only its own running tasks on this share', async () => {
    state.access = ACCESS;
    const otherDevice = providerShareGuestPeer('share-1', 'member-1', 'desktop');
    setRemoteAgentHandler({
      handle: vi.fn(),
      abortAll: vi.fn(),
      turnRunningControllers: () => [
        GUEST,
        otherDevice,
        providerShareGuestPeer('share-1', 'member-2', 'laptop'),
        providerShareGuestPeer('share-2', 'member-1', 'laptop'),
        'same-account-mac',
      ],
    });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({
      providers: [{ id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true, guestRunning: 99 }],
    }));
    try {
      const listed = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] }) as { ok: true; result: { providers: Array<Record<string, unknown>> } };
      expect(listed.result.providers[0]).toMatchObject({ id: 'anthropic', guestRunning: 2 });

      setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn() });
      const old = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] }) as { ok: true; result: { providers: Array<Record<string, unknown>> } };
      expect(old.result.providers[0]).not.toHaveProperty('guestRunning');
    } finally {
      registry.reset();
    }
  });

  it('only reads anonymous group status on explicit requests, scoped to the authorized provider', async () => {
    state.access = ACCESS;
    const sharedGroupStatus = vi.fn(async (): Promise<ProviderShareGroupState[] | null> => ['busy', 'needs-update']);
    setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), sharedGroupStatus });
    setProviderGroupRemoteHandler({ handle: vi.fn(), decorateProviderList: (value) => value, sharedGroupSize: () => 2 });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    const provider = { id: 'anthropic', remoteInvocationEnabled: true, groupSize: 2, groupStatus: ['available', 'available'] };
    registry.register('maker:provider:list', async () => ({ providers: [provider, { id: 'private-provider', remoteInvocationEnabled: true }] }));
    try {
      const normal = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] });
      expect(normal).toMatchObject({ ok: true, result: { providers: [{ id: 'anthropic', groupSize: 2 }] } });
      expect(JSON.stringify(normal)).not.toContain('groupStatus');
      expect(sharedGroupStatus).not.toHaveBeenCalled();
      const explicit = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true, providerId: 'private-provider' }] });
      expect(explicit).toMatchObject({ ok: true, result: { providers: [{ id: 'anthropic', groupStatus: ['busy', 'needs-update'] }] } });
      expect(sharedGroupStatus).toHaveBeenCalledWith('anthropic', GUEST);
      expect(JSON.stringify(explicit)).not.toContain('private-provider');

      sharedGroupStatus.mockRejectedValueOnce(new Error('status read failed'));
      const failed = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true }] });
      expect(failed.ok).toBe(true);
      expect(JSON.stringify(failed)).not.toContain('groupStatus');
      setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn() });
      const old = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true }] });
      expect(old.ok).toBe(true);
      expect(JSON.stringify(old)).not.toContain('groupStatus');
      setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), sharedGroupStatus });

      sharedGroupStatus.mockImplementation(async () => { state.access = null; return ['available', 'busy']; });
      const revoked = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true }] });
      expect(revoked.ok).toBe(false);
      expect(JSON.stringify(revoked)).not.toContain('groupStatus');
    } finally {
      registry.reset();
    }
  });
});

describe('provider group channel', () => {
  it('serves same-account computers only', async () => {
    const handle = vi.fn(async () => ({ kind: 'none' }));
    setProviderGroupRemoteHandler({ handle, decorateProviderList: (result) => result, sharedGroupSize: () => null });
    await expect(runInvoke('same-account-mac', { channel: 'provider-group:remote', args: [{ action: 'view', providerId: 'anthropic' }] }))
      .resolves.toEqual({ ok: true, result: { kind: 'none' } });
    expect(handle).toHaveBeenCalledWith('same-account-mac', { action: 'view', providerId: 'anthropic' });

    state.access = ACCESS;
    handle.mockClear();
    await expect(runInvoke(GUEST, { channel: 'provider-group:remote', args: [{ action: 'view', providerId: 'anthropic' }] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(handle).not.toHaveBeenCalled();
  });

  it('gives this computer’s running counts to same-account computers only', async () => {
    const decorateProviderList = vi.fn(async (result: unknown) => {
      const value = result as { providers: Array<Record<string, unknown>> };
      return { ...value, providers: value.providers.map((p) => ({ ...p, runningTurns: 2 })) };
    });
    setProviderGroupRemoteHandler({ handle: vi.fn(), decorateProviderList, sharedGroupSize: () => null });
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', async () => ({
      providers: [{ id: 'anthropic', name: 'Anthropic', remoteInvocationEnabled: true, runningTurns: 9 }],
    }));
    try {
      const listed = await runInvoke('same-account-mac', { channel: 'maker:provider:list', args: [] }) as { ok: true; result: { providers: Array<Record<string, unknown>> } };
      expect(listed.result.providers[0]).toMatchObject({ id: 'anthropic', runningTurns: 2 });

      state.access = ACCESS;
      decorateProviderList.mockClear();
      const guest = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] }) as { ok: true; result: { providers: Array<Record<string, unknown>> } };
      expect(guest.result.providers[0]).toMatchObject({ id: 'anthropic' });
      expect(guest.result.providers[0]).not.toHaveProperty('runningTurns');
      expect(decorateProviderList).not.toHaveBeenCalled();
    } finally {
      registry.reset();
    }
  });
});

describe('provider share revoke', () => {
  it('limits standby revocation to named guest sessions', async () => {
    const abortControllers = vi.fn();
    const abortSessions = vi.fn(async () => {});
    const purgeControllers = vi.fn();
    setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), abortControllers, abortSessions, purgeControllers });
    const revoked = new Set(['revoked']);
    await abortProviderShareSessions(new Map([[GUEST, revoked], ['same-account-mac', revoked]]));
    expect(abortSessions).toHaveBeenCalledExactlyOnceWith(new Map([[GUEST, revoked]]));
    expect(abortControllers).not.toHaveBeenCalled();
    expect(purgeControllers).not.toHaveBeenCalled();
  });

  it('requires the host cleanup acknowledgement for standby revocation', async () => {
    setRemoteAgentHandler(null);
    await expect(revokeProviderShareControllers(() => true, true, true)).rejects.toThrow('cleanup is unavailable');
    const purgeControllers = vi.fn(async (_match: (peer: string) => boolean, _strict?: boolean) => { throw new Error('cleanup busy'); });
    setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), purgeControllers });
    await expect(revokeProviderShareControllers(() => true, true, true)).rejects.toThrow('cleanup busy');
    expect(purgeControllers).toHaveBeenCalledWith(expect.any(Function), true);
    expect(purgeControllers.mock.calls[0][0](GUEST)).toBe(true);
    expect(purgeControllers.mock.calls[0][0]('same-account-mac')).toBe(false);
  });

  it('only touches provider-share guests and routes purge to the remote agent host', async () => {
    const abortControllers = vi.fn<(match: (controller: string) => boolean) => Promise<void>>(async () => undefined);
    const purgeControllers = vi.fn<(match: (controller: string) => boolean) => Promise<void>>(async () => undefined);
    setRemoteAgentHandler({
      handle: vi.fn(),
      abortAll: vi.fn(),
      abortControllers,
      purgeControllers,
      activeControllers: () => [GUEST, 'same-account-mac'],
    });
    expect(providerShareActiveControllers()).toEqual([GUEST]);
    await revokeProviderShareControllers(() => true, false);
    const abortMatch = abortControllers.mock.calls[0][0];
    expect(abortMatch(GUEST)).toBe(true);
    expect(abortMatch('same-account-mac')).toBe(false);
    await revokeProviderShareControllers(() => true, true);
    expect(purgeControllers).toHaveBeenCalledTimes(1);
  });
});

describe('provider share insights delivery', () => {
  function setup() {
    state.access = ACCESS;
    const visibility = { quota: true, usage: false, revision: 0 };
    const insights = createProviderShareInsightsReader({
      captureScope: () => () => undefined, scopeKey: () => 'owner', access: () => state.access,
      revision: () => 0, visibility: () => ({ ...visibility }),
      shares: () => [{ ...ACCESS, hostDeviceId: 'host', providerLabel: 'Provider', createdAt: '', requests: [], members: [] }],
      owner: () => ({ displayName: 'Owner', avatarUrl: null }),
      history: vi.fn(), quota: async () => ({ group: false, partial: false, accounts: [] }),
    });
    setProviderShareAccess({ guestAccess: () => state.access, ensureKnown: async () => undefined, hasShares: () => true, insights, insightsCurrent: insights.isCurrent });
    const client = fakeClient(); __testing.setActiveClient(client);
    const payload = { channel: 'provider-share:insights:v1', args: [{ version: 1, includeUsage: false }] };
    return { visibility, client, payload };
  }
  it.each([false, true])('refuses outbox data after closing permissions (reopened=%s)', async (reopened) => {
    const { visibility, client, payload } = setup();
    vi.mocked(client.sendInvokeResult).mockImplementationOnce(() => { throw new Error('temporary backpressure'); });
    await __testing.handleInvoke(client, GUEST, 'insights', payload);
    expect(vi.mocked(client.sendInvokeResult).mock.calls[0]?.[2]).toMatchObject({ ok: true, result: { capabilities: { quota: true } } });
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    visibility.quota = reopened; visibility.revision += reopened ? 2 : 1;
    __testing.flushRemoteInvokeResultOutbox(GUEST);
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toMatchObject({ ok: false });
  });
  it('re-reads a reused request id and never opens a remote agent', async () => {
    const { visibility, client, payload } = setup();
    const handle = vi.fn(); setRemoteAgentHandler({ handle, abortAll: vi.fn() });
    await __testing.handleInvoke(client, GUEST, 'same-request', payload);
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toMatchObject({ ok: true, result: { capabilities: { quota: true } } });
    visibility.quota = false; visibility.revision++;
    await __testing.handleInvoke(client, GUEST, 'same-request', payload);
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toMatchObject({ ok: true, result: { capabilities: { quota: false }, quota: null } });
    expect(handle).not.toHaveBeenCalled();
  });
});

describe('sharedProviderView catalog coalescing and short-lived cache', () => {
  const GUEST_A = providerShareGuestPeer('share-a', 'member-a', 'laptop-a');
  const GUEST_B = providerShareGuestPeer('share-b', 'member-b', 'laptop-b');
  const ACCESS_A = { shareId: 'share-a', memberId: 'member-a', providerId: 'anthropic' };
  const ACCESS_B = { shareId: 'share-b', memberId: 'member-b', providerId: 'openai' };

  function openGuestLink(client: ReturnType<typeof fakeClient>, peer: string): void {
    __testing.setActiveClient(client);
    __testing.handleLinkOpen(
      client,
      peer,
      `open-${peer}`,
      { controllerName: 'Guest Laptop', protocolVersion: 1, appVersion: '1.0.0', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] },
      0,
      true,
    );
  }

  function makeCatalog(options: { anthropicFast?: boolean; openaiFast?: boolean; extraModel?: string } = {}) {
    return {
      dataOwnerId: 'owner-1',
      ownerGeneration: 1,
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          agents: ['claude-code'],
          remoteInvocationEnabled: true,
          subscriptionFastPolicy: { allowFast: options.anthropicFast ?? true, groupAllowsFast: true },
          models: {
            'claude-code': [
              { id: 'claude-opus-5-5', supportsFastMode: true, supportsUltrafastMode: true },
              { id: 'claude-sonnet-5', supportsFastMode: true },
              ...(options.extraModel ? [{ id: options.extraModel }] : []),
            ],
          },
        },
        {
          id: 'openai',
          name: 'OpenAI',
          agents: ['codex'],
          remoteInvocationEnabled: true,
          subscriptionFastPolicy: { allowFast: true, groupAllowsFast: options.openaiFast ?? false },
          models: {
            codex: [
              { id: 'gpt-5.5', supportsFastMode: true, supportsUltrafastMode: true },
              { id: 'gpt-5.4', supportsFastMode: true },
            ],
          },
        },
      ],
    };
  }

  async function registerReadHandlers(listHandler: () => Promise<unknown>) {
    const { __testing: registry } = await import('../invoke-registry');
    registry.reset();
    registry.register('maker:provider:list', listHandler);
    registry.register('maker:get-capabilities', async () => ({
      hasFastMode: true,
      availableModels: [
        { id: 'claude-opus-5-5', supportsFastMode: true, supportsUltrafastMode: true },
        { id: 'claude-sonnet-5', supportsFastMode: true, supportsUltrafastMode: true },
        { id: 'claude-haiku-5', supportsFastMode: true, supportsUltrafastMode: true },
        { id: 'gpt-5.5', supportsFastMode: true, supportsUltrafastMode: true },
        { id: 'gpt-5.4', supportsFastMode: true, supportsUltrafastMode: true },
      ],
    }));
    registry.register('maker:list-available-agents', async () => ['claude-code', 'codex', 'pi']);
    registry.register('maker:agent:status', async () => ({
      binaryReady: true, binaryPath: '/secret/bin', authReady: true,
    }));
    return registry;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces concurrent reads across guests and channels while preserving per-guest model and fast projections', async () => {
    let resolveList!: (value: unknown) => void;
    const listProviders = vi.fn(() => new Promise((resolve) => { resolveList = resolve; }));
    const registry = await registerReadHandlers(listProviders);
    const accessByPeer = new Map<string, { shareId: string; memberId: string; providerId: string } | null>([
      [GUEST_A, ACCESS_A],
      [GUEST_B, ACCESS_B],
    ]);
    setProviderShareAccess({
      guestAccess: (peer) => accessByPeer.get(peer) ?? null,
      modelAllowed: (peer, providerId, modelId) => (
        peer === GUEST_A ? providerId === 'anthropic' && modelId === 'claude-opus-5-5'
          : peer === GUEST_B ? providerId === 'openai' && modelId === 'gpt-5.5'
          : false
      ),
      revision: () => 1,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    try {
      const reads = Promise.all([
        runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }),
        runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }),
        runInvoke(GUEST_A, { channel: 'maker:agent:status', args: ['claude-code'] }),
        runInvoke(GUEST_B, { channel: 'maker:get-capabilities', args: ['codex'] }),
        runInvoke(GUEST_B, { channel: 'maker:agent:status', args: ['codex'] }),
      ]);
      await vi.waitFor(() => expect(listProviders).toHaveBeenCalledTimes(1));
      resolveList(makeCatalog({ anthropicFast: true, openaiFast: false }));

      const [capA, agentsA, statusA, capB, statusB] = await reads;
      expect(listProviders).toHaveBeenCalledTimes(1);
      expect(capA).toMatchObject({
        ok: true,
        result: {
          hasFastMode: true,
          availableModels: [{ id: 'claude-opus-5-5', supportsFastMode: true, supportsUltrafastMode: true }],
        },
      });
      expect(agentsA).toEqual({ ok: true, result: ['claude-code'] });
      expect(statusA).toMatchObject({ ok: true, result: { binaryReady: true } });
      expect(capB).toMatchObject({
        ok: true,
        result: {
          hasFastMode: false,
          availableModels: [{ id: 'gpt-5.5', supportsFastMode: false, supportsUltrafastMode: false }],
        },
      });
      expect(statusB).toMatchObject({ ok: true, result: { binaryReady: true } });
    } finally {
      registry.reset();
    }
  });

  it('reuses a short-lived snapshot while a provider-share guest link observes broadcasts and expires after TTL', async () => {
    vi.useFakeTimers();
    let extraModel: string | undefined;
    const listProviders = vi.fn(async () => makeCatalog({ extraModel }));
    const registry = await registerReadHandlers(listProviders);
    const client = fakeClient();
    setProviderShareAccess({
      guestAccess: (peer) => (peer === GUEST_A ? ACCESS_A : peer === GUEST_B ? ACCESS_B : null),
      revision: () => 1,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    openGuestLink(client, GUEST_A);
    expect(hasBroadcastTapListener()).toBe(true);
    try {
      await expect(runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
        .resolves.toMatchObject({ ok: true });
      await expect(runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toEqual({ ok: true, result: ['claude-code'] });
      await expect(runInvoke(GUEST_A, { channel: 'maker:agent:status', args: ['claude-code'] }))
        .resolves.toMatchObject({ ok: true, result: { binaryReady: true } });
      await expect(runInvoke(GUEST_B, { channel: 'maker:get-capabilities', args: ['codex'] }))
        .resolves.toMatchObject({ ok: true, result: { hasFastMode: false } });
      expect(listProviders).toHaveBeenCalledTimes(1);

      extraModel = 'claude-haiku-5';
      vi.advanceTimersByTime(__testing.sharedProviderCatalogCacheTtlMs - 1);
      await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      const afterExpiry = await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(2);
      expect(afterExpiry).toMatchObject({
        ok: true,
        result: { availableModels: expect.arrayContaining([expect.objectContaining({ id: 'claude-haiku-5' })]) },
      });
    } finally {
      registry.reset();
    }
  });

  it.each([
    ['maker:provider:changed', () => tapWindowBroadcast('maker:provider:changed', {})],
    ['maker:agents:changed', () => tapWindowBroadcast('maker:agents:changed', {})],
    ['provider-group:changed', () => tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, {})],
    ['controlled-model-catalog:changed', () => tapWindowBroadcast(CONTROLLED_MODEL_CATALOG_CHANGED, {})],
    ['notifyProviderShareCatalogChanged', () => notifyProviderShareCatalogChanged('anthropic')],
    ['revalidateRemoteModelAccess', () => revalidateRemoteModelAccess()],
    ['revokeProviderShareControllers', () => revokeProviderShareControllers(() => false, false)],
    ['setProviderGroupRemoteHandler', () => setProviderGroupRemoteHandler(null)],
    ['invalidateSharedProviderCatalogCache', () => invalidateSharedProviderCatalogCache()],
  ])('invalidates the short-lived snapshot immediately on %s (including while activeClient is detached)', async (_label, trigger) => {
    let anthropicFast = true;
    const listProviders = vi.fn(async () => makeCatalog({ anthropicFast }));
    const registry = await registerReadHandlers(listProviders);
    const client = fakeClient();
    setProviderShareAccess({
      guestAccess: (peer) => (peer === GUEST_A ? ACCESS_A : null),
      revision: () => 1,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    openGuestLink(client, GUEST_A);
    try {
      const before = await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(before).toMatchObject({ ok: true, result: { hasFastMode: true } });
      expect(listProviders).toHaveBeenCalledTimes(1);

      __testing.setActiveClient(null);
      anthropicFast = false;
      await trigger();
      __testing.setActiveClient(client);

      const after = await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(2);
      expect(after).toMatchObject({ ok: true, result: { hasFastMode: false } });
    } finally {
      registry.reset();
    }
  });

  it('invalidates on share access revision bump, prevents stale in-flight cache fill, never caches failures, and evicts on disconnect', async () => {
    let revision = 1;
    let call = 0;
    let resolveFirst!: (value: unknown) => void;
    const listProviders = vi.fn(() => {
      call += 1;
      if (call === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      if (call === 2) return Promise.resolve(makeCatalog({ anthropicFast: false }));
      if (call === 3) return Promise.reject(new Error('[MODEL_VISIBILITY_NOT_READY] warming'));
      return Promise.resolve(makeCatalog({ anthropicFast: true }));
    });
    const registry = await registerReadHandlers(listProviders);
    const client = fakeClient();
    setProviderShareAccess({
      guestAccess: (peer) => (peer === GUEST_A ? ACCESS_A : null),
      revision: () => revision,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    openGuestLink(client, GUEST_A);
    try {
      const firstRead = runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      await vi.waitFor(() => expect(listProviders).toHaveBeenCalledTimes(1));
      tapWindowBroadcast('maker:provider:changed', {});
      resolveFirst(makeCatalog({ anthropicFast: true }));
      await expect(firstRead).resolves.toMatchObject({ ok: true, result: { hasFastMode: true } });

      const secondRead = await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(2);
      expect(secondRead).toMatchObject({ ok: true, result: { hasFastMode: false } });

      revision = 2;
      await expect(runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('MODEL_VISIBILITY_NOT_READY') } });
      expect(listProviders).toHaveBeenCalledTimes(3);

      await expect(runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toEqual({ ok: true, result: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(4);

      handleControllerOffline(GUEST_A);
      expect(hasBroadcastTapListener()).toBe(false);
      await runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] });
      expect(listProviders).toHaveBeenCalledTimes(5);

      openGuestLink(client, GUEST_A);
      await runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] });
      dropAllControllers(client, 'toggle-off');
      expect(hasBroadcastTapListener()).toBe(false);
      await runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] });
      expect(listProviders).toHaveBeenCalledTimes(7);
    } finally {
      registry.reset();
    }
  });

  it('does not let revoking one coalesced guest poison another authorized guest sharing the same in-flight read', async () => {
    let resolveList!: (value: unknown) => void;
    const listProviders = vi.fn(() => new Promise((resolve) => { resolveList = resolve; }));
    const registry = await registerReadHandlers(listProviders);
    const accessByPeer = new Map<string, { shareId: string; memberId: string; providerId: string } | null>([
      [GUEST_A, ACCESS_A],
      [GUEST_B, ACCESS_B],
    ]);
    setProviderShareAccess({
      guestAccess: (peer) => accessByPeer.get(peer) ?? null,
      revision: () => 1,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    try {
      const readA = runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      const readB = runInvoke(GUEST_B, { channel: 'maker:get-capabilities', args: ['codex'] });
      await vi.waitFor(() => expect(listProviders).toHaveBeenCalledTimes(1));

      accessByPeer.set(GUEST_A, null);
      resolveList(makeCatalog());

      await expect(readA).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
      await expect(readB).resolves.toMatchObject({
        ok: true,
        result: { availableModels: expect.arrayContaining([expect.objectContaining({ id: 'gpt-5.5' })]) },
      });
    } finally {
      registry.reset();
    }
  });

  it('isolates cached snapshots across owner scope and generation switches', async () => {
    let activeOwner = { ownerScopeKey: 'account:owner-a:1', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 } };
    let boundaryPending = false;
    const customTap = createBroadcastTap({
      activeOwnerScopeKey: () => activeOwner.ownerScopeKey,
      getActiveDataOwnerPushStamp: () => ({ ...activeOwner.ownerStamp }),
      isAppSessionBoundaryPending: () => boundaryPending,
    });
    const listProviders = vi.fn(async () => ({
      dataOwnerId: activeOwner.ownerStamp.dataOwnerId,
      ownerGeneration: activeOwner.ownerStamp.ownerGeneration,
      providers: [{
        id: 'anthropic',
        name: 'Anthropic',
        agents: ['claude-code'],
        remoteInvocationEnabled: true,
        models: { 'claude-code': [{ id: activeOwner.ownerStamp.dataOwnerId === 'owner-a' ? 'claude-opus-5-5' : 'claude-sonnet-5' }] },
      }],
    }));
    const dispatch = createInboundDispatch({
      app: { getVersion: () => '0.0.0-test' } as never,
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: false,
        keepAwake: false,
        revokedControllers: [],
        disabledControlDeviceIds: [],
        lastKnownDeviceNames: {},
      }),
      noteControllerAccessAllowed: () => {},
      noteControllerAccessDenied: () => {},
      syncRemoteControlAccessGeneration: () => 0,
      dispatchLocalInvoke: async (channel) => {
        if (channel === 'maker:provider:list') return listProviders();
        if (channel === 'maker:get-capabilities') {
          return { availableModels: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5' }] };
        }
        throw new Error(`unexpected channel ${channel}`);
      },
      assertRemoteBotInvocationAllowed: async () => {},
      projectRemoteSessionResult: async (_c, r) => r,
      projectRemoteBotPush: async (_c, p) => p,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: () => {},
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => {},
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      MAX_SHARED_TASK_TOPICS,
      refreshSharedTaskPeer: async () => {},
      releaseSharedTaskWatchesOnWorkdirChange: () => {},
      admitSharedTaskFsWatchTopics: async () => ({ topics: [], verified: new Set<string>(), isFresh: () => true }),
      setBroadcastTapListener: customTap.setBroadcastTapListener,
      broadcastTap: { ...realBroadcastTap, ...customTap },
      RECOVERY_CHECKPOINT_MARKER,
      sanitizeBotAuthorizationMetaForRemote: (v) => v,
      projectInteractionDismissedForRemote: (v) => v,
      projectInteractionRequestForRemote: (v) => v,
      remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'rejected' }),
      executeTaskTags: async () => ({ tags: [], sessions: [] }),
      TASK_TAG_CHANNEL,
    });
    dispatch.setProviderShareAccess({
      guestAccess: (peer) => (peer === GUEST_A ? ACCESS_A : null),
      revision: () => 1,
      ensureKnown: async () => undefined,
      hasShares: () => true,
    });
    const client = fakeClient();
    dispatch.__testing.setActiveClient(client);
    dispatch.__testing.handleLinkOpen(
      client,
      GUEST_A,
      'open-owner-test',
      { controllerName: 'Guest Laptop', protocolVersion: 1, appVersion: '1.0.0', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] },
      0,
      true,
    );

    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'claude-opus-5-5' }] } });
    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'claude-opus-5-5' }] } });
    expect(listProviders).toHaveBeenCalledTimes(1);

    boundaryPending = true;
    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: false });
    boundaryPending = false;

    activeOwner = { ownerScopeKey: 'account:owner-b:2', ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 2 } };
    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'claude-sonnet-5' }] } });
    expect(listProviders).toHaveBeenCalledTimes(2);
  });

  it('sends bounded shutdown link-close only to active remote-agent controllers and does zero work when idle', () => {
    const closeLink = vi.fn();
    const client = { closeLink } as unknown as Parameters<typeof dropAllControllers>[0];

    setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), activeControllers: () => [] });
    dropAllControllers(client, 'shutdown');
    expect(closeLink).not.toHaveBeenCalled();

    const peers = Array.from({ length: 80 }, (_, i) => `ps:share-1:guest-${i}`);
    let closed = false;
    const abortAll = vi.fn(() => { closed = true; });
    setRemoteAgentHandler({
      handle: vi.fn(),
      abortAll,
      activeControllers: () => (closed ? [] : peers),
    });
    dropAllControllers(client, 'shutdown');
    expect(abortAll).toHaveBeenCalledWith('app-quit');
    expect(closeLink).toHaveBeenCalledTimes(64);
    expect(closeLink).toHaveBeenCalledWith('ps:share-1:guest-0', 'shutdown', 'inbound');
  });
});
