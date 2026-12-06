import { createProviderShareInsightsReader } from '../providerShareInsights';
/**
 * 被控端对供应商分享受邀者(另一个账号)的入口：只建后台链路、只放行远程 Agent 与过滤后的供应商列表，
 * 订阅与其他通道一律拒绝；撤权后迟到的结果不再带出数据；撤权只会命中受邀者对端。
 */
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
  setRemoteUtilityTextHandler,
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

// Unit regression: old consumers cannot query maker:subscription-pool:quota.
// Exercise real authorized dispatch with only legacy arguments; a full default
// account must not hide a second usable account, or expose pool data to guests.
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
    // A valid grant for this one provider never admits the peer to the
    // account-level catalog and group invalidations.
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

  // Unit regression (2026-11-30): refusing an unleased guest at link-open must close with 'user'
  // (immediate LINK_NOT_OPEN without durable revocation or transport-timeout reopen/breaker loops).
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

  // Unit regression (2026-11-30): when a previously accepted guest link loses access (e.g. delegated lease expiry)
  // and later hits admission with ACCESS_REVOKED, dispatch must close the stale inbound link so the guest tears it down
  // instead of sending further invokes hours later. Transient owner readiness denials must keep the link open.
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

    // Transient readiness denial keeps the link intact.
    state.access = null;
    denial = 'snapshot-not-loaded';
    await __testing.handleInvoke(client, GUEST, 'inv-pending', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
    expect(client.closeLink).not.toHaveBeenCalled();

    // Definitive ACCESS_REVOKED admission refusal sends the error result and closes the stale inbound link with 'user'.
    denial = 'delegation-expired';
    await __testing.handleInvoke(client, GUEST, 'inv-expired', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
    expect(vi.mocked(client.sendInvokeResult).mock.calls.at(-1)?.[2]).toEqual({
      ok: false,
      error: { code: 'ACCESS_REVOKED', message: 'provider share is not available' },
    });
    expect(client.closeLink).toHaveBeenCalledExactlyOnceWith(GUEST, 'user', 'inbound');
  });
});

// Same-account auxiliary inference must not become a new guest capability or
// leak a completed answer after its provider/model permission was revoked.
// Existing remote-agent tests do not cover this independent short-text channel.
describe('remote utility text dispatch', () => {
  it('dispatches exact short-text requests for the owner, but refuses a share guest', async () => {
    const handle = vi.fn(async () => ({ version: 1 as const, op: 'caps' as const, ok: true as const, hostEpoch: 'epoch', allowedRoutes: [] }));
    setRemoteUtilityTextHandler({ handle, abortAll: vi.fn(), abortController: vi.fn(), revalidateModelAccess: vi.fn(), resultIsCurrent: () => true });
    await expect(runInvoke('same-account-controller', { channel: 'maker:utility-text:v1', args: [{ version: 1, op: 'caps' }] }))
      .resolves.toMatchObject({ ok: true, result: { op: 'caps' } });
    state.access = ACCESS;
    await expect(runInvoke(GUEST, { channel: 'maker:utility-text:v1', args: [{ version: 1, op: 'caps' }] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('rechecks a completed result at the final send boundary', () => {
    const client = fakeClient();
    const response = { version: 1 as const, op: 'caps' as const, ok: true as const, hostEpoch: 'epoch', allowedRoutes: [] };
    const resultIsCurrent = vi.fn(() => false);
    setRemoteUtilityTextHandler({ handle: vi.fn(), abortAll: vi.fn(), abortController: vi.fn(), revalidateModelAccess: vi.fn(), resultIsCurrent });
    __testing.sendInvokeResultSafe(client, 'same-account-controller', 'utility-request', { ok: true, result: response }, 'maker:utility-text:v1');
    expect(client.sendInvokeResult).toHaveBeenCalledWith('same-account-controller', 'utility-request', expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'ACCESS_REVOKED' }) }));
    expect(resultIsCurrent).toHaveBeenCalledWith('same-account-controller', response);
  });
});

describe('provider share invoke', () => {
  // Unit / real invoke boundary: metadata must survive as bounded wire causes,
  // so O cannot turn an owner's refusal into another executor's grant/check.
  // Previous coverage only exercised admission denials, not handler exceptions.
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

  // Production 2026-12-03, unit: explicit bracketed [REMOTE_AGENT_*] wire errors must not be
  // clobbered by providerShareDelegationErrorKind, and delegate failures must emit a sanitized
  // executor warning instead of disappearing silently.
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

  // #10848 unit: real dispatch admission, post-handler and send/outbox gates
  // must retain bounded pending diagnostics without admitting or leaking data.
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

  it('allows only the remote agent and the filtered provider list', async () => {
    state.access = ACCESS;
    // #8010: a shared provider must not expose its owner's other model sources.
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

  // 2026-11-26 linked shares (agent-net-linked-provider-shares.md): an Agent-Net key registers only over the share owner's
  // own authenticated guest link. Unit, real dispatch gate; minimal failing input: a guest without owner catalog access
  // (a delegated executor's peer) registering a key, or a link error surfacing as a refusal the guest would retire the share on.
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
    // Access ends while this computer is linking: the route never leaves it.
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
        // Exact ids: `x[1m]` is a separate catalog model the shared provider does not list.
        result: { availableModels: [{ id: 'claude-opus-5-5' }], permissionModes: [{ id: 'default' }],
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } },
      });
      await expect(runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['codex'] }))
        .resolves.toMatchObject({ ok: true, result: { availableModels: [] } });
      await expect(runInvoke(GUEST, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toEqual({ ok: true, result: ['claude-code'] });
      // Readiness only says whether an agent the share serves is installed (no sign-in, path or identity).
      await expect(runInvoke(GUEST, { channel: 'maker:agent:status', args: ['claude-code'] }))
        .resolves.toEqual({ ok: true, result: { binaryReady: true,
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(runInvoke(GUEST, { channel: 'maker:agent:status', args: ['codex'] }))
        .resolves.toEqual({ ok: true, result: { binaryReady: false,
          providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(runInvoke(GUEST, { channel: 'maker:get-capabilities', args: ['../x'] }))
        .resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('INVALID_PARAMS') } });
      // A failed read of the shared provider is reported, not answered as an empty list.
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
    expect(projected.modelVisibilityOverrides).toEqual({ 'claude-code:anthropic:opus': false });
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
          { id: 'deepseek-v4-lite', displayName: 'DeepSeek V4 Lite' },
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
      // Built-in provider shares never enumerate plugin engines.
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

      // When all models are filtered out for a member, defaultModelAllowed: false prevents synthesizing default.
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
    // 台数只来自本机的组设置，目录里原有的值不算；组内电脑名单照旧不给。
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
      // 同一成员两台电脑各一个在跑；其他受邀者、其他分享与分享者本人(同账号)的都不算。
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

      // 远程 Agent 服务较旧、给不出时不带这个字段(目录里原有的值也去掉)。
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
      // Normal directory reads must not recursively query groups or trust injected status.
      const normal = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [] });
      expect(normal).toMatchObject({ ok: true, result: { providers: [{ id: 'anthropic', groupSize: 2 }] } });
      expect(JSON.stringify(normal)).not.toContain('groupStatus');
      expect(sharedGroupStatus).not.toHaveBeenCalled();
      const explicit = await runInvoke(GUEST, { channel: 'maker:provider:list', args: [{ includeSharedGroupStatus: true, providerId: 'private-provider' }] });
      expect(explicit).toMatchObject({ ok: true, result: { providers: [{ id: 'anthropic', groupStatus: ['busy', 'needs-update'] }] } });
      // 带上读状态的受邀者：分享来的组内电脑按其拥有者是否同意过这个人显示(转分享，provider-sharing.md §4.3)。
      expect(sharedGroupStatus).toHaveBeenCalledWith('anthropic', GUEST);
      expect(JSON.stringify(explicit)).not.toContain('private-provider');

      // An old host or failed status read still supplies its ordinary model catalog.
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

      // 受邀者看不到分享者电脑上的总运行数(含分享者本人与其他受邀者的任务)。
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

/* 新只读通道的实际发送边界：开关变化不会撤销成员关系，但必须阻止重放旧数据。
 * 原有测试只覆盖关系撤销。unit；注入 reader，无外网或真实等待。 */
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

/*
 * 依据：dispatch.ts 的 `sharedProviderView` 服务于 provider-share 只读接口
 * （`maker:get-capabilities`、`maker:list-available-agents`、`maker:agent:status`），
 * 生产供应商组主机曾因每次调用都隐式触发全量 `maker:provider:list` 导致队列与 CPU 饱和。
 * 覆盖缺口：原有单测仅校验单次裁剪结果，未覆盖跨受邀者/跨通道在途合并、短时只读缓存与 TTL、
 * 各类目录/策略/权限/代次/owner 变更的立即失效、在途失效防回填、失败不缓存，以及多受邀者权限与撤权隔离。
 * 最小失败输入：两名受邀者并发或连续调用 `maker:get-capabilities`/`maker:list-available-agents`/`maker:agent:status`
 * 时重复执行多次 `maker:provider:list`，或变更/撤权/切换 owner 后返回旧快照。
 * Tier：unit（纯进程内 dispatch 与 fake client / fake timers，无外网、磁盘或真实子进程）。
 */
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

      // Even if activeClient is transiently detached during reconnect, catalog signals still invalidate.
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
      // 1. In-flight invalidation: a broadcast during flight #1 prevents flight #1 from filling the cache.
      const firstRead = runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      await vi.waitFor(() => expect(listProviders).toHaveBeenCalledTimes(1));
      tapWindowBroadcast('maker:provider:changed', {});
      resolveFirst(makeCatalog({ anthropicFast: true }));
      await expect(firstRead).resolves.toMatchObject({ ok: true, result: { hasFastMode: true } });

      const secondRead = await runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(2);
      expect(secondRead).toMatchObject({ ok: true, result: { hasFastMode: false } });

      // 2. Access revision bump invalidates immediately; failure is never cached and next read retries.
      revision = 2;
      await expect(runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('MODEL_VISIBILITY_NOT_READY') } });
      expect(listProviders).toHaveBeenCalledTimes(3);

      await expect(runInvoke(GUEST_A, { channel: 'maker:list-available-agents', args: [] }))
        .resolves.toEqual({ ok: true, result: ['claude-code'] });
      expect(listProviders).toHaveBeenCalledTimes(4);

      // 3. Disconnecting the last guest detaches broadcastTap and evicts the cache.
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

    // Boundary pending refuses cached read rather than leaking owner-a's snapshot.
    boundaryPending = true;
    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: false });
    boundaryPending = false;

    // Switching owner forces a fresh read and never serves owner-a's cached catalog.
    activeOwner = { ownerScopeKey: 'account:owner-b:2', ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 2 } };
    await expect(dispatch.runInvoke(GUEST_A, { channel: 'maker:get-capabilities', args: ['claude-code'] }))
      .resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'claude-sonnet-5' }] } });
    expect(listProviders).toHaveBeenCalledTimes(2);
  });

  // Unit: host shutdown notifies active remote-agent controllers (captured before abortAll marks them closing),
  // caps best-effort notifications at 64 peers to avoid burst/quit stalls, and sends 0 frames when idle.
  it('sends bounded shutdown link-close only to active remote-agent controllers and does zero work when idle', () => {
    const closeLink = vi.fn();
    const client = { closeLink } as unknown as Parameters<typeof dropAllControllers>[0];

    // Idle non-shared provider: zero active controllers -> zero closeLink calls.
    setRemoteAgentHandler({ handle: vi.fn(), abortAll: vi.fn(), activeControllers: () => [] });
    dropAllControllers(client, 'shutdown');
    expect(closeLink).not.toHaveBeenCalled();

    // Active remote-agent controllers: captured BEFORE abortAll clears them, capped at 64.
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
