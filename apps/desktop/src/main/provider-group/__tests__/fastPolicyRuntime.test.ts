import { sharedTaskFailureReason, canRetrySharedTaskRecovery } from '../../../shared/sharedTaskRecovery.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderGroupConfig } from '../../../shared/providerGroup.js';
import type { RemoteAgentHostDeps } from '../../remote-agent/host/runHost.js';
import type { ProviderShareUsageStore } from '../../device-link/providerShareUsageStore.js';
import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';
import { reshareKeyFor } from '../../remote-agent/host/groupRelay.js';
import { createProviderGroupExternalLoad } from '../externalLoad.js';
import type { ProviderGroupPickInput, ProviderGroupPickResult, ProviderGroupRouter } from '../router.js';
import { providerShareGuestPeer, type ProviderShareOwned, type RemoteAgentFastPolicy, type RemoteAgentRequest } from '@cindy/device-link';

const state = vi.hoisted(() => ({
  owner: 'test',
  stopHost: () => Promise.resolve(),
  hostHandler: null as null | {
    handle(controller: string, raw: unknown): Promise<unknown>;
    purgeControllers?: (match: (controller: string) => boolean, requireComplete?: boolean) => Promise<void>;
  },
  config: null as ProviderGroupConfig | null,
  subscription: true,
  old: new Set<string>(),
  offline: new Set<string>(),
  broken: new Set<string>(),
  beforeCaps: undefined as undefined | (() => Promise<void>),
  invokeRefusal: undefined as undefined | 'caps' | 'fast-policy',
  calls: [] as Array<{ device: string; command: Record<string, any> }>,
  notify: vi.fn(async () => {}),
  self: 'self' as string | null,
  direct: false,
  planDevice: 'one',
  plan: vi.fn(),
  approved: true,
  accessDenial: undefined as 'member-cleanup-pending' | 'snapshot-not-loaded' | undefined,
  delegatedAllowed: true,
  modelChanged: undefined as (() => void) | undefined,
  groupChanged: undefined as ((providerId: string) => void) | undefined,
  shareOwner: 'test',
  shares: [] as ProviderShareOwned[],
  revoked: [] as string[],
  hostDeps: undefined as RemoteAgentHostDeps | undefined,
  usage: undefined as ProviderShareUsageStore | undefined,
  hostChanged: undefined as (() => void) | undefined,
  pair: null as null | { generation: string; expiresAt: number; ownerDeviceId: string; executorDeviceId: string },
  check: vi.fn(),
  failGrant: false,
  grants: 0,
  warnings: [] as unknown[][],
  failGrantError: undefined as Error | undefined,
  failRevokeError: undefined as Error | undefined,
  supportsDirect: true,
  agentNetStandby: false,
  supportsFastCache: false,
  delegateCalls: [] as RemoteAgentRequest[],
  accountView: undefined as unknown,
  beforeAccount: undefined as undefined | (() => Promise<void>),
  switchToken: vi.fn<(...args: unknown[]) => string>(() => randomUUID()),
  leaseTtlMs: 30 * 60_000,
  skipExecutorDelegate: false,
}));
function ownedShareSnapshot(): readonly ProviderShareOwned[] | null {
  if (state.owner !== state.shareOwner) return null;
  return state.shares.map((share) => ({ ...share, members: state.approved ? share.members : [] }));
}
function ownedGuestAccess(peer: string) {
  if (state.accessDenial) return null;
  if (peer !== providerShareGuestPeer('share', 'member', 'laptop')) return null;
  const share = ownedShareSnapshot()?.find((entry) => entry.shareId === 'share' && entry.hostDeviceId === 'self');
  const member = share?.members.find((entry) => entry.memberId === 'member' && entry.status === 'active');
  return share && member ? { shareId: share.shareId, memberId: member.memberId, providerId: share.providerId } : null;
}
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'one' }));
vi.mock('../../device-link/providerShareApi.js', () => ({
  providerShareOwnerKey: () => state.owner,
  checkProviderShareDelegation: (...args: unknown[]) => state.check(...args),
  clearProviderShareDelegationChecks: () => {},
  providerShareDelegationRetryAt: () => 0,
  grantProviderShareDelegation: async ({ executorDeviceId }: { executorDeviceId: string }) => {
    state.grants++;
    if (state.failGrantError) throw state.failGrantError;
    if (state.failGrant) throw Error('server unavailable');
    state.pair = { generation: randomUUID(), expiresAt: Date.now() + state.leaseTtlMs,
      ownerDeviceId: 'self', executorDeviceId };
    return state.pair;
  },
  // The server contract is one generation per G/M pair, not one per task.
  revokeProviderShareDelegation: async ({ generation }: { generation: string }) => {
    if (state.failRevokeError) throw state.failRevokeError;
    if (state.pair?.generation === generation) state.pair = null;
  },
}));
vi.mock('../../device-link/settings-store.desktop.js', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: state.revoked, agentNetEnabled: state.agentNetStandby }),
  onDeviceLinkSettingChanged: () => () => {},
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: () => true,
  remoteProviderAccessEpoch: () => 'current',
}));
vi.mock('../../device-link/agentNetSharing.js', () => ({
  agentNetSharingRoute: () => state.agentNetStandby ? { resourceId: 'share' } : null,
  agentNetProviderExecutorProof: () => state.agentNetStandby && state.pair ? { ...state.pair, delegation: { id: 'test-signed' } } : null,
  waitAgentNetProviderExecutorProof: () => null,
}));
vi.mock('../../device-link/providerShareHost.js', () => ({
  // This fixture replaces common guest access; keep the service's synchronous phase callback live.
  withProviderShareGuestAccessSnapshot: <T>(read: () => T): T => read(),
  getProviderShareHostLoadedSnapshot: ownedShareSnapshot,
  ownedProviderShareGuestAccess: ownedGuestAccess,
  ownedProviderShareGuestDenial: () => state.accessDenial ?? (!ownedShareSnapshot() ? 'host-scope-stale' : !state.approved ? 'member-not-active' : null),
  providerShareGuestDenial: () => state.accessDenial ?? (!ownedShareSnapshot() ? 'host-scope-stale' : !state.approved ? 'member-not-active' : null),
  providerShareGuestAccess: ownedGuestAccess,
  verifyProviderShareMemberGeneration: async (member: { shareId: string; memberId: string; joinedAt: string }) => {
    const saved = ownedShareSnapshot()?.find((share) => share.shareId === member.shareId && share.hostDeviceId === 'self')
      ?.members.find((entry) => entry.memberId === member.memberId);
    if (!saved || saved.status !== 'active' || saved.joinedAt !== member.joinedAt) {
      throw Error('Provider share membership changed during grant');
    }
  },
  onProviderShareHostChanged: (callback: () => void) => { state.hostChanged = callback; return () => {}; },
}));
vi.mock('../../device-link/remoteModelAccess.js', () => ({
  remoteModelAccess: { allows: () => true, allowsDelegatedExecution: () => state.delegatedAllowed,
    subscribe: (callback: () => void) => { state.modelChanged = callback; return () => {}; } },
}));
vi.mock('../../device-link/providerShareUsageStore.js', async (original) => ({
  ...await original<typeof import('../../device-link/providerShareUsageStore.js')>(),
  installProviderShareUsageStore: () => state.usage!,
  getProviderShareUsageStore: () => state.usage,
}));
vi.mock('../../remote-agent/host/runHost.js', () => ({
  createRemoteAgentHost: (deps: RemoteAgentHostDeps) => { state.hostDeps = deps; return {
    dispose: state.stopHost,
    handle: async () => ({ version: 1 }),
    issueDirectGroupSwitchToken: (...args: unknown[]) => state.switchToken(...args),
    purgeControllers: vi.fn(async () => undefined),
    activeControllers: () => [],
  }; },
}));
vi.mock('../../remote-agent/controller/runClient.js', () => ({
  RemoteAgentRunClient: { caps: async () => ({ directGuestExecution: state.supportsDirect, guestRelay: state.supportsDirect,
    directGuestStandby: state.agentNetStandby,
    ...(state.supportsFastCache ? { subscriptionFastPolicyCache: true } : {}) }) },
}));
vi.mock('../../remote-agent/controller/service', () => ({ remoteAgentPollerFor: vi.fn() }));
vi.mock('../guestRelay.js', () => ({
  createProviderGroupGuestRelay: () => ({
    plan: (...args: unknown[]) => state.plan(...args),
    trackRun: () => ({ setRunning() {}, release() {} }),
    connect: (device: string) => {
      if (state.offline.has(device)) throw Error('executor offline');
      return { invoke: async ([request]: RemoteAgentRequest[]) => {
      state.delegateCalls.push(request);
      if (request.op === 'delegate') {
        if (state.skipExecutorDelegate) return false;
        return delegation.applyProviderShareDelegation('self', request);
      }
      throw Error(`Unexpected remote command: ${request.op}`);
    } }; },
  }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => state.owner, isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../../device-link/dispatch.desktop.js', () => ({
  revokeProviderShareControllers: vi.fn(async () => undefined),
  setRemoteAgentHandler(handler: typeof state.hostHandler) { state.hostHandler = handler; },
}));
vi.mock('../../device-link/providerShareReshare.js', () => ({ handleProviderShareReshare() {}, providerShareReshareAllows() {} }));
vi.mock('../reshareRuntime.js', () => ({ providerGroupReshare: {} }));
vi.mock('../runtime.js', () => ({
  getProviderGroupOwnerScope: () => state.owner,
  hasProviderGroupContinuityHandler: () => false,
}));
vi.mock('../../remote-agent/host/limitsStore.js', () => ({
  readRemoteAgentLimitsState: () => ({ value: {} }),
  onRemoteAgentLimitsChanged: () => () => {},
}));
vi.mock('../../remote-agent/host/providerAccess', () => ({ createGuestProviderRouteBinder: () => vi.fn() }));
vi.mock('../../remote-agent/host/transcripts', () => ({}));
vi.mock('../../cindy-media/generatedImageStorage', () => ({}));
vi.mock('../../goal-host/usageLimit.js', () => ({}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({}));
vi.mock('../../maker-host/session-provider-store.js', () => ({ bindHostedSessionProvider() {} }));
vi.mock('../../maker-host/guest-provider-route-store.js', () => ({}));
vi.mock('../../usage/providerPartyUsageStore.js', () => ({
  flushProviderPartyUsage: async () => {}, currentProviderPartyUsageStore: () => ({}),
}));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fast-sync-'));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn(...args: unknown[]) { state.warnings.push(args); }, error() {} }) }));
vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  activeOwnerScopeKey: () => state.owner,
  ownerScopedUserDataPath: (file: string) => path.join(temporary, state.owner, file),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({
    providers: [
      { id: 'openai', auth: { method: state.subscription ? 'oauth' : 'apiKey', native: 'codex' } },
    ],
  }),
}));
vi.mock('../../maker-host/subscription-fast-policy.js', () => ({
  notifySubscriptionFastPolicyChanged: () => state.notify(),
}));
vi.mock('../store.js', () => ({
  readProviderGroup: () => state.config,
  listProviderGroups: () => (state.config ? { openai: state.config } : {}),
  onProviderGroupChanged: (callback: (providerId: string) => void) => {
    state.groupChanged = callback;
    return () => { if (state.groupChanged === callback) state.groupChanged = undefined; };
  },
}));
vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => state.self,
  remoteBackgroundInvoke: async (
    device: string,
    _channel: string,
    args: Array<Record<string, any>>,
  ) => {
    const command = args[0];
    state.calls.push({ device, command });
    if (state.invokeRefusal && command.op === state.invokeRefusal) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_ACCESS_DENIED] request denied' } };
    }
    if (command.action === 'session') {
      await state.beforeAccount?.();
      return { ok: true, result: state.accountView };
    }
    if (command.op === 'caps') await state.beforeCaps?.();
    if (state.broken.has(device)) throw Error('[LINK_NOT_OPEN] disconnected');
    if (state.offline.has(device))
      return { ok: false, error: { code: 'IPC_ERROR', message: 'offline' } };
    if (command.op === 'caps')
      return {
        ok: true,
        result: {
          version: 1,
          maxRuns: 10,
          uploadChunkBytes: 1024,
          maxPayloadBytes: 8192,
          ...(!state.old.has(device) ? { subscriptionFastPolicy: true } : {}),
          ...(state.supportsFastCache ? { subscriptionFastPolicyCache: true } : {}),
        },
      };
    if (state.direct && command.op === 'fast-policy') {
      state.self = device;
      try { return { ok: true, result: await runtime.receiveGroupFastPolicy('self', command as RemoteAgentFastPolicy) }; }
      finally { state.self = 'self'; }
    }
    return { ok: true, result: { revision: command.revision, allowFast: command.allowFast } };
  },
}));
const runtime = await import('../fastPolicyRuntime.js');
const { groupFastPolicyStore, createGroupFastPolicyStore } = await import('../fastPolicyStore.js');
const delegation = await import('../../device-link/providerShareDelegatedAccess.js');
const { createProviderShareUsageStore } = await import('../../device-link/providerShareUsageStore.js');
const { installRemoteAgentHost, disposeRemoteAgentHost } = await import('../../remote-agent/host/service.js');
const realGuestRelay = await vi.importActual<typeof import('../guestRelay.js')>('../guestRelay.js');
let sequence = 0;
beforeEach(() => {
  state.stopHost = () => Promise.resolve();
  state.self = 'self';
  state.direct = false;
  state.planDevice = 'one';
  state.plan.mockReset().mockImplementation(async () => ({ kind: 'member', agentDeviceId: state.planDevice,
    providerId: 'openai', memberKey: `device:${state.planDevice}:openai`, sameAccount: true }));
  state.approved = true;
  state.accessDenial = undefined;
  state.delegatedAllowed = true;
  state.modelChanged = undefined;
  state.revoked = [];
  state.pair = null;
  state.failGrant = false;
  state.grants = 0;
  state.warnings = [];
  state.failGrantError = undefined;
  state.failRevokeError = undefined;
  state.supportsDirect = true;
  state.agentNetStandby = false;
  state.supportsFastCache = false;
  state.leaseTtlMs = 30 * 60_000;
  state.skipExecutorDelegate = false;
  state.delegateCalls = [];
  state.usage = undefined;
  state.check.mockReset().mockImplementation(async ({ executorDeviceId }) =>
    state.pair?.executorDeviceId === executorDeviceId ? { active: true, ...state.pair, ...(state.agentNetStandby ? { proofId: 'test-signed' } : {}) } : { active: false });
  state.owner = `owner-${++sequence}`;
  state.shareOwner = state.owner;
  state.shares = [{ shareId: 'share', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: 'self',
    createdAt: '2026-10-28T00:00:00.000Z', requests: [],
    members: [{ memberId: 'member', status: 'active', joinedAt: '2026-10-28T00:00:00.000Z',
      displayName: 'Guest', avatarUrl: null, region: 'global' }] }];
  state.subscription = true;
  state.calls = [];
  state.old.clear();
  state.offline.clear();
  state.broken.clear();
  state.beforeCaps = undefined;
  state.invokeRefusal = undefined;
  state.accountView = undefined;
  state.beforeAccount = undefined;
  state.switchToken.mockReset().mockImplementation(() => randomUUID());
  state.notify.mockReset().mockResolvedValue(undefined);
  state.config = {
    strategy: 'expiring',
    autoSwitch: true,
    allowFast: false,
    members: ['one', 'two'].map((device) => ({
      key: `device:${device}:openai`,
      kind: 'device',
      agentDeviceId: device,
      providerId: 'openai',
      limit: 10,
      weight: 1,
      paused: false,
    })),
  };
});
afterEach(async () => {
  disposeRemoteAgentHost();
  await state.usage?.flush();
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

const guestPeer = providerShareGuestPeer('share', 'member', 'laptop');
const directTask = (sessionId: string) => hostSessionIdFor(guestPeer, sessionId);
const usageFile = () => path.join(temporary, state.owner, 'usage.json');
async function installDirectHost() {
  state.direct = true;
  state.usage = createProviderShareUsageStore(usageFile());
  // Host snapshot preparation persists the membership baseline before admission.
  // Use the real ledger on initial install and restart; never bypass its cleanup fence.
  await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
  installRemoteAgentHost({ userDataDir: path.join(temporary, state.owner),
    getMaker: () => { throw Error('Allocation must not start an agent on O'); } });
}
const allocate = (sessionId: string) => state.hostDeps!.directGuestExecution!.allocate(guestPeer,
  { op: 'allocate', sessionId, agentKind: 'codex', model: 'gpt-5' });

// #10848, unit: production Host + real ledger. Existing location tests only
// asserted rejection, so business refusals could lose their public diagnosis.
// A normally located task followed by revoked access/cleanup/provider change is
// the minimal failure; the unchanged original location is the passing control.
it.each([['revoked', 'denied'], ['cleanup', 'authorization'], ['unloaded', 'authorization'], ['early-cleanup', 'authorization'], ['early-snapshot', 'authorization'], ['provider', 'history']] as const)(
  'classifies direct history refusal %s as %s without exposing private details', async (condition, reason) => {
  await installDirectHost();
  await allocate('diagnostic10848');
  const locate = () => state.hostDeps!.directGuestExecution!.locate!(guestPeer,
    { op: 'direct-locate', sessionId: 'diagnostic10848' });
  expect(await locate()).toEqual({ deviceId: 'one' });
  if (condition === 'revoked') state.approved = false;
  if (condition === 'cleanup') vi.spyOn(state.usage!, 'memberGenerationReady').mockReturnValue(false);
  if (condition === 'unloaded') state.owner = 'another-account';
  if (condition === 'early-cleanup') state.accessDenial = 'member-cleanup-pending';
  if (condition === 'early-snapshot') state.accessDenial = 'snapshot-not-loaded';
  if (condition === 'provider') state.shares[0].providerId = 'private-provider';
  const error = await locate().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error('Expected a history refusal');
  expect(sharedTaskFailureReason(error)).toBe(reason);
  expect(error.message).toContain('[SHARED_TASK_STAGE_owner]');
  expect(error.message).not.toMatch(/private-provider|laptop|cleanup|Provider share/);
  expect(canRetrySharedTaskRecovery(error)).toBe(false);
});

// Unit: real O allocation/ledger must distinguish denial and policy from
// transport failure without forwarding the upstream secret-bearing message.
// Previous coverage only asserted null; a pinned restore needs an actionable cause.
it.each(['policy', 'denied', 'timeout', 'rate', 'service', 'unsupported', 'unknown'] as const)('reports pinned history blocker %s without changing legacy fallback', async reason => {
  await installDirectHost();
  await allocate('diagnostic-history');
  if (reason === 'policy') state.delegatedAllowed = false;
  else if (reason === 'denied') state.revoked = ['one'];
  else if (reason === 'unsupported') state.supportsDirect = false;
  else state.failGrantError = Object.assign(new Error('https://private.invalid/?token=secret'),
    { code: reason === 'timeout' ? 'TIMEOUT' : reason === 'rate' ? 'RATE_LIMITED' : reason === 'service' ? 'NETWORK_ERROR' : 'PRIVATE_FAILURE' });
  const pinned = state.hostDeps!.directGuestExecution!.allocate(guestPeer, {
    op: 'allocate', sessionId: 'diagnostic-history', agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'one',
  });
  await expect(pinned).rejects.toThrow(`[SHARED_TASK_RECOVERY_${reason}]`);
  await expect(pinned).rejects.toThrow(`[SHARED_TASK_STAGE_${reason === 'unsupported' ? 'capability'
    : reason === 'policy' || reason === 'denied' ? 'allocation' : 'authorization'}]`);
  await expect(pinned).rejects.not.toThrow('private.invalid');
  await expect(allocate('diagnostic-history')).resolves.toBeNull();
  expect(await state.hostDeps!.directGuestExecution!.locate!(guestPeer, { op: 'direct-locate', sessionId: 'diagnostic-history' })).toEqual({ deviceId: 'one' });
});
function failAllocationAt(stage: 'Fast' | 'commit' | 'register') {
  if (stage === 'Fast') state.notify.mockRejectedValue(Error('native policy failed'));
  else vi.spyOn(state.usage!, stage === 'commit' ? 'commitDirectReceiptRoute' : 'registerDirectReceiptRoute')
    .mockRejectedValue(Error('journal write failed'));
}

// #7976: service reinstall must fence the old filesystem cleanup, including
// an intermediate host that is disposed before that cleanup finishes (unit).
it('waits for retired hosts before dispatching and rejects an obsolete replacement', async () => {
  let release!: () => void;
  const cleaning = new Promise<void>(resolve => { release = resolve; });
  state.stopHost = () => cleaning;
  await installDirectHost();
  disposeRemoteAgentHost();
  state.stopHost = () => Promise.resolve();
  await installDirectHost();
  const obsolete = state.hostHandler!.handle('controller', { op: 'caps' }).catch(error => error);
  disposeRemoteAgentHost();
  await installDirectHost();
  let completed = false;
  const request = state.hostHandler!.handle('controller', { op: 'caps' }).then(result => {
    completed = true;
    return result;
  });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);
    release();
    await expect(request).resolves.toEqual({ version: 1 });
    expect(await obsolete).toMatchObject({ message: expect.stringContaining('REMOTE_AGENT_UNAVAILABLE') });
  } finally {
    release();
    await Promise.all([request, obsolete]);
  }
});

// Unit / real installed O callbacks + durable journal. Previously only active
// 30-minute receipts were tested: expiry/restart could send a native ID to M2.
// Location grants no authority; the current guest and fresh lease still gate use.
describe('durable direct task routing', () => {
  const locate = (sessionId: string, peer = guestPeer) => state.hostDeps!.directGuestExecution!.locate!(peer,
    { op: 'direct-locate', sessionId });
  // Unit integration: O prepares a spare without reserving a turn or creating
  // native task history. M permits only a separate admitted task under that grant.
  it('prepares a standby for a guest whose tasks normally run on the owner', async () => {
    state.agentNetStandby = true;
    await installDirectHost();
    const direct = state.hostDeps!.directGuestExecution!;
    state.plan.mockResolvedValueOnce({ kind: 'local' });
    const task = { agentKind: 'codex' as const, model: 'gpt-5' };
    await expect(direct.allocate(guestPeer, { op: 'allocate', ...task, sessionId: 'owner-task', prepareStandby: true }))
      .resolves.toEqual({ canPrepareStandby: true });
    const sessionId = randomUUID();
    await expect(direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId }))
      .resolves.toMatchObject({ deviceId: 'one', standby: true });
    expect(state.plan.mock.lastCall![0]).toMatchObject({ reserve: false });
    expect(await locate(sessionId)).toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, sessionId)).toBe(false);
    const admissionId = randomUUID();
    expect(await delegation.admitAgentNetProviderStandby(guestPeer, { op: 'standby-admit', ...task,
      sessionId: 'offline-task', sourceSessionId: sessionId, admissionId }, async () => new Map())).toMatchObject({ generation: admissionId });
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'offline-task')).toBe(true);
    state.failGrantError = Object.assign(new Error('sharing control unavailable'), { status: 503 });
    await expect(direct.allocate(guestPeer, { op: 'allocate', ...task, sessionId: 'during-outage', prepareStandby: true }))
      .resolves.toEqual({ standbyRetry: true });
  });
  // Unit integration: O's live budget has no offline delegated enforcement.
  // Exercise real allocation, policy callback and M lease revocation together.
  it('withdraws direct leases when a member requires live budget checks, preserving history affinity', async () => {
    await installDirectHost();
    await allocate('budget-history');
    expect(delegation.delegatedProviderShareTaskAccess(guestPeer, 'budget-history')).not.toBeNull();
    state.delegatedAllowed = false;
    state.modelChanged!();
    await vi.waitFor(() => expect(delegation.delegatedProviderShareTaskAccess(guestPeer, 'budget-history')).toBeNull());
    expect(await allocate('budget-new')).toBeNull();
    expect(await allocate('budget-history')).toBeNull();
    expect(await locate('budget-history')).toEqual({ deviceId: 'one' });
    state.delegatedAllowed = true;
    expect((await allocate('budget-history'))?.deviceId).toBe('one');
  });
  it('renews the original M after 31 minutes and O restart, despite a new M2 plan', async () => {
    await installDirectHost();
    const first = await allocate('history');
    expect(first?.deviceId).toBe('one');
    disposeRemoteAgentHost();
    await state.usage!.flush();
    // Advance the persisted receipt's age instead of the OS file-lock clock.
    // This is the disk image an O restart sees 31 minutes after allocation.
    const persisted = JSON.parse(fs.readFileSync(usageFile(), 'utf8'));
    for (const route of persisted.directReceiptRoutes) route.expiresAt -= 31 * 60_000;
    fs.writeFileSync(usageFile(), JSON.stringify(persisted));
    state.planDevice = 'two';
    await installDirectHost();
    expect(await allocate('history')).toMatchObject({ deviceId: 'one' });
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    expect(state.pair?.generation).not.toBe(first?.generation);
  });

  it('returns null for legacy history and never exposes another member or account location', async () => {
    await installDirectHost();
    expect(await allocate('history')).not.toBeNull();
    expect(await locate('legacy')).toBeNull();
    await expect(locate('history', providerShareGuestPeer('share', 'other-member', 'laptop'))).rejects.toThrow();
    state.approved = false;
    await expect(locate('history')).rejects.toThrow();
    state.approved = true;
    state.owner = 'another-account';
    await expect(locate('history')).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });

  it('keeps the pin and fails closed when M1 is unavailable or no longer allowed', async () => {
    await installDirectHost();
    expect(await allocate('history')).not.toBeNull();
    state.planDevice = 'two';
    state.offline.add('one');
    expect(await allocate('history')).toBeNull();
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    state.offline.clear();
    const removedMember = state.config!.members.find((member) => member.key === 'device:one:openai')!;
    state.config!.members = state.config!.members.filter((member) => member.key !== 'device:one:openai');
    // 2026-12-04: removing M1 immediately blocks re-allocating existing direct tasks on M1
    // (failing closed with `history` recovery while keeping locate pinned to M1 so G triggers direct-switch).
    expect(await allocate('history')).toBeNull();
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    // Re-adding M1 restores allocation until the device itself is revoked.
    state.config!.members.push(removedMember);
    expect(await allocate('history')).toMatchObject({ deviceId: 'one' });
    state.revoked = ['one'];
    expect(await allocate('history')).toBeNull();
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    await expect(state.hostDeps!.directGuestExecution!.allocate(guestPeer,
      { op: 'allocate', sessionId: 'history', agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'two' })).rejects.toThrow('[SHARED_TASK_RECOVERY_history]');
  });

  it('clears the durable pin only when O accepts the switch token', async () => {
    await installDirectHost();
    expect(await allocate('history')).not.toBeNull();
    state.planDevice = 'two';
    const direct = state.hostDeps!.directGuestExecution!;
    const { token } = await direct.switch(guestPeer, { op: 'direct-switch', sessionId: 'history' });
    expect(token).toBeTruthy();
    await expect(direct.switched!(guestPeer, 'history', 'wrong-token')).resolves.toBe(false);
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    const handoff = vi.spyOn(state.usage!, 'markDirectTaskRelayed')
      .mockRejectedValueOnce(Error('handoff journal write failed'));
    await expect(direct.switched!(guestPeer, 'history', token!)).rejects.toThrow('handoff journal write failed');
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    handoff.mockRestore();
    await expect(direct.switched!(guestPeer, 'history', token!)).resolves.toBe(true);
    await expect(direct.switched!(guestPeer, 'history', token!)).resolves.toBe(true);
    disposeRemoteAgentHost();
    await state.usage!.flush();
    await installDirectHost();
    expect(await locate('history')).toBeNull();
  });

  // Unit, direct-execution §7: real installed O service must fence both the
  // startup's generation and M's account probe. Existing coverage only moved
  // to another physical executor and never raced the probe with reauthorization.
  it.each(['available', 'removed', 'unconfirmed-removal', 'no-account', 'replaced', 'revoked'] as const)(
    'permits one same-M account handoff only from current executor evidence: %s', async mode => {
      await installDirectHost();
      const first = await allocate('account-recovery');
      state.accountView = mode === 'removed' || mode === 'unconfirmed-removal'
        ? { providerId: 'openai', state: 'unavailable', routeProviderId: 'openai',
          ...(mode === 'removed' ? { replacementProviderId: 'openai' } : {}) }
        : { providerId: 'openai', state: 'bound', account: {
        isDefault: false, number: 2, status: 'limited', paused: false,
        blocked: true, switchAvailable: mode !== 'no-account',
      } };
      state.plan.mockImplementation(async ({ exclude }) => exclude.has('device:one:openai')
        ? { kind: 'member', agentDeviceId: 'two', providerId: 'openai', memberKey: 'device:two:openai', sameAccount: true }
        : { kind: 'member', agentDeviceId: 'one', providerId: 'openai', memberKey: 'device:one:openai', sameAccount: true });
      const direct = state.hostDeps!.directGuestExecution!;
      // Stale failures must not even query accounts or reuse the new token.
      expect(await direct.switch(guestPeer, { op: 'direct-switch', sessionId: 'account-recovery',
        generation: randomUUID() })).toEqual({});
      expect(state.calls.some(call => call.command.action === 'session')).toBe(false);
      if (mode === 'replaced') state.beforeAccount = async () => { await allocate('account-recovery'); };
      if (mode === 'revoked') state.beforeAccount = async () => { state.approved = false; };
      const result = await direct.switch(guestPeer, { op: 'direct-switch', sessionId: 'account-recovery',
        generation: first!.generation });
      expect(state.calls.find(call => call.command.action === 'session')).toMatchObject({ device: 'one', command: {
        providerId: 'openai', model: 'gpt-5', sessionId: directTask('account-recovery'),
      } });
      if (mode === 'replaced' || mode === 'revoked') {
        expect(result).toEqual({});
        expect(state.switchToken).not.toHaveBeenCalled();
      } else {
        expect(result.token).toBeTruthy();
        expect(state.switchToken).toHaveBeenCalledWith(guestPeer, 'account-recovery',
          expect.any(Set), ...(mode === 'available' || mode === 'removed' ? [true] : []));
        expect(await locate('account-recovery')).toEqual({ deviceId: 'one' });
      }
    },
  );

  // Unit, provider-sharing §4.3 / direct-execution §7: the installed direct
  // switch must use the real guest planner's per-person approval. The old
  // fixture always returned a same-account member, hiding this missing identity.
  it.each([true, false])('issues a direct switch only for a spare approved for this guest: approved=%s', async approved => {
    await installDirectHost();
    await allocate('reshare-recovery');
    const spare = { ...state.config!.members[1]!, key: 'share:spare:openai' as const,
      kind: 'share' as const, agentDeviceId: 'share:spare' };
    state.config!.members[1] = spare;
    const externalLoad = createProviderGroupExternalLoad({ now: Date.now });
    const planner = realGuestRelay.createProviderGroupGuestRelay({
      readGroup: () => state.config,
      reshareAllows: (device, key) => approved && device === spare.agentDeviceId && key === reshareKeyFor('share', 'member'),
      scope: () => ({ isCurrent: () => true, externalLoad, router: {
        pick: async ({ exclude }: ProviderGroupPickInput): Promise<ProviderGroupPickResult> => exclude?.has(spare.key)
          ? { kind: 'unavailable' as const, resolved: [] }
          : { kind: 'member' as const, member: spare, label: 'spare', resolved: [] },
      } as ProviderGroupRouter }),
      connect: () => { throw Error('Switch planning must not start the spare'); },
      now: Date.now, log: { warn() {} },
    });
    state.plan.mockImplementation(input => planner.plan(input));
    const result = await state.hostDeps!.directGuestExecution!.switch(guestPeer,
      { op: 'direct-switch', sessionId: 'reshare-recovery' });
    expect(Boolean(result.token)).toBe(approved);
    expect(await locate('reshare-recovery')).toEqual({ deviceId: 'one' });
  });

  // Unit, direct-execution §7: after a direct task's 30-minute lease expires
  // (or O restarts), O must still issue a direct-switch token from the durable
  // historical location so G can silently hand off to another group member when
  // original M cannot be restored, while keeping autoSwitch/access/generation fences.
  it.each(['expired', 'removed-member', 'uncommitted-provisional', 'auto-switch-off', 'revoked', 'model-disallowed', 'stale-generation'] as const)(
    'switches a durable historical direct location after lease expiry: %s', async mode => {
      await installDirectHost();
      const first = await allocate('expired-history');
      expect(first?.generation).toBeTruthy();
      disposeRemoteAgentHost();
      await state.usage!.flush();
      // Age the persisted receipt past its 30-minute lease and simulate an O
      // restart so only the durable historical location remains.
      const persisted = JSON.parse(fs.readFileSync(usageFile(), 'utf8'));
      const savedRoute = persisted.directReceiptRoutes.find((route: { sessionId: string }) => route.sessionId === 'expired-history');
      expect(savedRoute).toBeTruthy();
      savedRoute.expiresAt -= 31 * 60_000;
      if (mode === 'uncommitted-provisional') {
        const provisional = { ...savedRoute, generation: randomUUID(),
          expiresAt: Date.now() + 30 * 60_000, createdAt: Date.now() };
        delete provisional.committedAt;
        persisted.directReceiptRoutes.push(provisional);
      }
      fs.writeFileSync(usageFile(), JSON.stringify(persisted));
      await installDirectHost();
      state.planDevice = 'two';
      if (mode === 'removed-member') {
        state.config!.members = state.config!.members.filter(member => member.key !== 'device:one:openai');
      }
      if (mode === 'auto-switch-off') state.config!.autoSwitch = false;
      if (mode === 'revoked') state.approved = false;
      if (mode === 'model-disallowed') state.delegatedAllowed = false;
      const direct = state.hostDeps!.directGuestExecution!;
      const result = await direct.switch(guestPeer, {
        op: 'direct-switch',
        sessionId: 'expired-history',
        ...(mode === 'stale-generation' ? { generation: randomUUID() } : {}),
      });
      const canSwitch = ['expired', 'removed-member', 'uncommitted-provisional'].includes(mode);
      // Historical fallback must not probe old M for a same-machine account swap.
      expect(state.calls.some(call => call.command.action === 'session')).toBe(false);
      if (canSwitch) {
        expect(result.token).toBeTruthy();
        expect(result.generation).toBe(first!.generation);
        expect(state.switchToken).toHaveBeenCalledWith(guestPeer, 'expired-history', new Set(['device:one:openai']));
        await expect(direct.switched!(guestPeer, 'expired-history', result.token!)).resolves.toBe(true);
        expect(await locate('expired-history')).toBeNull();
        if (mode === 'uncommitted-provisional') {
          // Uncommitted failed grant stays queued for reconcileDirectJournal rather
          // than being marked revoked before M confirms.
          const remaining = state.usage!.listActiveDirectReceiptRoutes(state.owner)
            .filter(route => route.sessionId === 'expired-history');
          expect(remaining).toHaveLength(1);
          expect(remaining[0]!.committedAt).toBeUndefined();
        }
      } else {
        expect(result).toEqual({});
        expect(state.switchToken).not.toHaveBeenCalled();
        if (mode !== 'revoked') expect(await locate('expired-history')).toEqual({ deviceId: 'one' });
      }
    },
  );

  it('retains historical affinity on release but clears it on accepted fresh O fallback', async () => {
    await installDirectHost();
    const first = await allocate('history');
    const direct = state.hostDeps!.directGuestExecution!;
    if (!first?.generation) throw new Error('Expected a direct task grant');
    await direct.release(guestPeer, { op: 'direct-release', sessionId: 'history', generation: first.generation });
    expect(await locate('history')).toEqual({ deviceId: 'one' });
    await expect(direct.acceptRelay!(guestPeer, 'history', true)).rejects.toThrow();
    await direct.acceptRelay!(guestPeer, 'history', false);
    disposeRemoteAgentHost();
    await state.usage!.flush();
    await installDirectHost();
    expect(await locate('history')).toBeNull();
  });
});

// Production entry: installRemoteAgentHost's allocate + real M delegation/Fast
// receiver and durable stores. Unit tier; transport, server pair API and member
// selection are in-memory boundaries. Existing policy tests never allocated two
// tasks or paused between Fast confirmation and granting an executable M lease.
// Regression: B rollback must not revoke A's pair; group Fast prohibition must
// be durable and applied before a guest can start (provider-groups.md §15).
describe('direct allocation authorization and Fast prebinding', () => {
  // Unit/integration: an authenticated grant must not accept M's stale ACK
  // after O lost/restored its revision state. Authorization still succeeds.
  it('runs ordinarily when a lower revision grant cannot replace the executor cached policy', async () => {
    state.supportsFastCache = true;
    state.direct = true;
    state.config!.allowFast = true;
    await installDirectHost();
    const task = directTask('task_a');
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: 100, allowFast: true,
      binding: { sessionId: 'task_a' } }, 'one', () => {}, task);
    expect(groupFastPolicyStore.allows(task, true)).toBe(true);
    state.config!.allowFast = false;
    expect(await allocate('task_a')).not.toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
    expect(groupFastPolicyStore.allows(task, true)).toBe(false);
    // An unbound group refresh or another low-revision task binding cannot
    // clear this task's ordinary-speed restriction.
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: 1, allowFast: false,
      binding: { sessionId: 'task_a' } }, 'one', () => {}, task);
    expect(groupFastPolicyStore.allows(task, true)).toBe(false);
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: 101, allowFast: false,
      binding: { sessionId: 'task_a' } }, 'one', () => {}, task);
    expect(groupFastPolicyStore.allows(task, true)).toBe(false);
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: 102, allowFast: true,
      binding: { sessionId: 'task_a' } }, 'one', () => {}, task);
    expect(groupFastPolicyStore.allows(task, true)).toBe(true);
  });
  it('continues an authorized task at ordinary speed after executor policy storage fails', async () => {
    state.supportsFastCache = true;
    state.direct = true;
    state.config!.allowFast = true;
    await installDirectHost();
    expect(await allocate('task_a')).not.toBeNull();
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(true);
    state.config!.allowFast = false;
    const failed = vi.spyOn(groupFastPolicyStore, 'receive').mockRejectedValue(new Error('Group Fast bindings could not be read'));
    expect(await allocate('task_a')).not.toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(false);
    failed.mockRestore();
    state.config!.allowFast = true;
    expect(await allocate('task_a')).not.toBeNull();
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(true);
  });

  it('does not reject a modern task grant when O cannot read its speed policy store', async () => {
    state.supportsFastCache = true;
    state.direct = true;
    await installDirectHost();
    const prepare = groupFastPolicyStore.prepare.bind(groupFastPolicyStore);
    vi.spyOn(groupFastPolicyStore, 'prepare').mockImplementation((...args) => state.self === 'self'
      ? Promise.reject(new Error('Group Fast policy could not be read')) : prepare(...args));
    expect(await allocate('task_a')).not.toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(false);
    // Opening on M binds its own live account policy as well. That local
    // default must not stand in for the missing authenticated O group policy.
    const config = state.config;
    state.self = 'one';
    state.config = null;
    try { await runtime.bindLocalHostedGroupFastPolicy('openai', directTask('task_a')); }
    finally { state.self = 'self'; state.config = config; }
    expect(groupFastPolicyStore.allows(directTask('task_a'))).toBe(true);
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(false);
  });
  // Unit/integration: real allocate -> delegate -> durable store. The old
  // prebinding path duplicates the server check; grant/renewal must carry policy.
  it('piggybacks speed restrictions on an authenticated grant and renewal without a separate Fast handshake', async () => {
    state.supportsFastCache = true;
    state.direct = true;
    await installDirectHost();
    expect(await allocate('task_a')).not.toBeNull();
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(false);
    expect(state.calls.filter(call => call.command.op === 'fast-policy')).toHaveLength(0);
    expect(state.check).toHaveBeenCalledTimes(1);
    expect(state.delegateCalls).toContainEqual(expect.objectContaining({ op: 'delegate', action: 'grant',
      fastPolicy: expect.objectContaining({ group: 'openai', allowFast: false }) }));
    state.config!.allowFast = true;
    expect(await allocate('task_a')).not.toBeNull();
    expect(groupFastPolicyStore.allows(directTask('task_a'), true)).toBe(true);
    expect(state.check).toHaveBeenCalledTimes(2);
  });
  it.each(['Fast', 'commit', 'register'] as const)(
    'keeps A executable when new B fails at %s', async (stage) => {
      await installDirectHost();
      expect(await allocate('task_a')).not.toBeNull();
      failAllocationAt(stage);
      expect(await allocate('task_b')).toBeNull();
      expect(state.pair).not.toBeNull();
      expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
      expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_b')).toBe(false);
      expect(state.usage!.listActiveDirectReceiptRoutes(state.owner).map((route) => route.sessionId))
        .toEqual(['task_a']);
    },
  );

  it.each(['Fast', 'commit', 'register'] as const)(
    'keeps sibling A authorized when B renewal and its restoration fail at %s', async (stage) => {
      await installDirectHost();
      expect(await allocate('task_a')).not.toBeNull();
      expect(await allocate('task_b')).not.toBeNull();
      failAllocationAt(stage);
      expect(await allocate('task_b')).toBeNull();
      expect(state.pair).not.toBeNull();
      expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
    },
  );

  it('revokes an unsuccessful allocation pair when no valid sibling needs it', async () => {
    await installDirectHost();
    failAllocationAt('Fast');
    expect(await allocate('task_b')).toBeNull();
    expect(state.pair).toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_b')).toBe(false);
  });

  it.each(['provisional', 'moved'] as const)(
    'does not preserve a pair for an obsolete committed sibling superseded by a %s assignment', async (latest) => {
      await installDirectHost();
      expect(await allocate('task_a')).not.toBeNull();
      const oldA = state.usage!.listActiveDirectReceiptRoutes(state.owner)[0];
      const newer = { ...oldA, generation: randomUUID(), committedAt: undefined,
        ...(latest === 'moved' ? { executorDeviceId: 'two', memberKey: 'device:two:openai' } : {}) };
      await state.usage!.registerDirectReceiptRoute(newer);
      if (latest === 'moved') await state.usage!.commitDirectReceiptRoute(newer);
      disposeRemoteAgentHost();
      await state.usage!.flush();
      await installDirectHost();
      failAllocationAt('Fast');
      expect(await allocate('task_b')).toBeNull();
      expect(state.pair).toBeNull();
    },
  );

  it('has no executable guest lease while durable Fast policy is still awaiting application', async () => {
    await installDirectHost();
    let entered!: () => void;
    let release!: () => void;
    const applying = new Promise<void>((resolve) => { entered = resolve; });
    const applied = new Promise<void>((resolve) => { release = resolve; });
    state.notify.mockImplementationOnce(() => { entered(); return applied; });
    const pending = allocate('task_a');
    await applying;
    const executableBeforeAck = delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a');
    const fastBeforeAck = groupFastPolicyStore.allows(directTask('task_a'));
    release();
    expect(await pending).not.toBeNull();
    expect(executableBeforeAck).toBe(false);
    expect(fastBeforeAck).toBe(false);
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task_a')).toBe(true);
    // Read fresh store instances to verify the restriction crossed the restart boundary.
    const restarted = createGroupFastPolicyStore({ scopeKey: () => state.owner,
      filePath: () => path.join(temporary, state.owner, 'provider-group-fast-policy.json') });
    expect(restarted.allows(directTask('task_a'))).toBe(false);
  });

  it.each(['grant', 'Fast'] as const)(
    'preserves A after O restarts with provisional B and restoration fails at %s', async (stage) => {
      await installDirectHost();
      expect(await allocate('task_a')).not.toBeNull();
      expect(await allocate('task_b')).not.toBeNull();
      const oldB = state.usage!.listActiveDirectReceiptRoutes(state.owner).find((row) => row.sessionId === 'task_b')!;
      const provisional = { ...oldB, generation: randomUUID(), committedAt: undefined };
      await state.usage!.registerDirectReceiptRoute(provisional);
      state.pair = { ...state.pair!, generation: provisional.generation };
      disposeRemoteAgentHost();
      await state.usage!.flush();
      await installDirectHost();
      if (stage === 'grant') state.failGrant = true;
      else failAllocationAt('Fast');
      state.hostChanged!();
      await vi.waitFor(() => expect(state.delegateCalls.some((request) => request.op === 'delegate'
        && request.action === 'revoke' && request.generation === provisional.generation)).toBe(true));
      expect(state.pair).not.toBeNull();
      expect(state.usage!.listActiveDirectReceiptRoutes(state.owner)
        .some((row) => row.sessionId === 'task_a' && row.committedAt !== undefined)).toBe(true);
    },
  );

  // Unit / installed O callbacks + real receipt ledger, fake clock. Repeated
  // snapshot/model/sweep triggers and host rebuild used to retry a failed
  // provisional restoration immediately. Other tests only exercised one sweep.
  it.each([false, true])('keeps failed receipt repairs cooled across reentry and host rebuild (revoked: %s)', async (revoked) => {
    state.supportsFastCache = true;
    await installDirectHost();
    await allocate('repair-history');
    const old = state.usage!.listActiveDirectReceiptRoutes(state.owner)[0];
    await state.usage!.registerDirectReceiptRoute({ ...old, generation: randomUUID(), committedAt: undefined });
    disposeRemoteAgentHost();
    await state.usage!.flush();
    await installDirectHost();
    vi.useFakeTimers({ toFake: ['performance'] });
    const retryAt = Date.now() + 90_000;
    state.failGrantError = Object.assign(Error('rate limited'), { statusCode: 429, retryAt });
    const before = state.grants;
    state.hostChanged!();
    await vi.waitFor(() => expect(state.grants).toBe(before + 1));
    for (let i = 0; i < 20; i++) { state.hostChanged!(); state.modelChanged!(); }
    vi.advanceTimersByTime(5_000);
    expect(state.grants).toBe(before + 1);
    disposeRemoteAgentHost();
    await state.usage!.flush();
    await installDirectHost();
    state.hostChanged!();
    vi.advanceTimersByTime(60_000);
    state.hostChanged!();
    expect(state.grants).toBe(before + 1);
    if (revoked) {
      state.approved = false;
      state.hostChanged!();
      await vi.waitFor(() => expect(state.delegateCalls.some(request => request.op === 'delegate'
        && request.action === 'revoke' && request.generation === old.generation), JSON.stringify({ old: old.generation,
          calls: state.delegateCalls, warnings: state.warnings,
          rows: state.usage!.listActiveDirectReceiptRoutes(state.owner),
        })).toBe(true));
      expect(await allocate('forbidden')).toBeNull();
      expect(state.grants).toBe(before + 1);
      return;
    }
    // Fresh foreground tasks are not blocked by this receipt's retry date.
    state.failGrantError = undefined;
    const foreground = allocate('foreground');
    await vi.waitFor(() => expect(state.grants, JSON.stringify(state.warnings)).toBe(before + 2), { timeout: 500 });
    expect(await foreground).not.toBeNull();
    vi.advanceTimersByTime(25_000);
    state.hostChanged!();
    await vi.waitFor(() => expect(state.usage!.listActiveDirectReceiptRoutes(state.owner)
      .filter(row => row.sessionId === 'repair-history'), JSON.stringify(state.warnings)).toHaveLength(1), { timeout: 1_000 });
    expect(state.usage!.listActiveDirectReceiptRoutes(state.owner)
      .find(row => row.sessionId === 'repair-history')?.committedAt).toBeDefined();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'foreground')).toBe(true);
  }, 5_000);
});

function blockCapabilitiesRequest() {
  let enter!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  state.beforeCaps = () => {
    enter();
    return blocked;
  };
  return {
    started,
    release() {
      state.beforeCaps = undefined;
      unblock();
    },
  };
}

describe('group owner to executor enforcement handshake', () => {
  it('keeps modern group routing ordinary after O policy storage fails without weakening old peers', async () => {
    vi.spyOn(groupFastPolicyStore, 'prepare').mockRejectedValue(new Error('Group Fast policy could not be read'));
    state.supportsFastCache = true;
    await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' })).resolves.toBeUndefined();
    state.supportsFastCache = false;
    await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' })).rejects.toThrow('could not be read');
  });
  // Unit/integration: modern best-effort returns false on mismatch instead
  // of throwing into the prohibition catch. Exercise independent binding.
  it.each(['revision rollback', 'executor write failure'] as const)('keeps an independently bound modern task ordinary after %s', async failure => {
    state.supportsFastCache = true;
    state.direct = true;
    state.config!.allowFast = false;
    const task = hostSessionIdFor('self', 'task');
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: failure === 'revision rollback' ? 100 : 1, allowFast: true,
      binding: { sessionId: 'task' } }, 'one', () => {});
    expect(groupFastPolicyStore.allows(task, true)).toBe(true);
    const writeFile = fs.writeFileSync;
    const writes = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      if (failure === 'executor write failure' && state.self === 'one') throw new Error('test executor disk unavailable');
      return writeFile(...args);
    });
    try {
      await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' }))
        .resolves.toBeUndefined();
    } finally { writes.mockRestore(); }
    expect(groupFastPolicyStore.allows(task, true)).toBe(false);
    await groupFastPolicyStore.receive('self', { group: 'openai', revision: 101, allowFast: true,
      binding: { sessionId: 'task' } }, 'one', () => {});
    expect(groupFastPolicyStore.allows(task, true)).toBe(true);
  });

  it('keeps a modern executor usable while its speed-policy ACK is pending', async () => {
    state.supportsFastCache = true;
    const receive = vi.spyOn(groupFastPolicyStore, 'acknowledge');
    state.direct = true;
    state.notify.mockRejectedValue(new Error('native speed update pending'));
    await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' }))
      .resolves.toBeUndefined();
    expect(receive).not.toHaveBeenCalled();
    expect(groupFastPolicyStore.allows(hostSessionIdFor('self', 'task'), true)).toBe(false);
  });
  // #7848 / PR #9063, unit: real sync/store with a failed peer and virtual
  // polling time. Initial-send failures alone miss the acknowledged-target
  // refresh path, which must retain backoff without rewriting policy on polls.
  it.each([false, true])('backs off failed peers up to five minutes without rewriting unchanged policy on polls (previously confirmed: %s)', async (confirmed) => {
    // Only virtualize the retry clock: filesystem lock mtimes use real Date.
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
    if (confirmed) {
      await runtime.syncGroupFastPolicy('openai');
      vi.advanceTimersByTime(15 * 60_000);
    }
    state.offline.add('one');
    await runtime.syncGroupFastPolicy('openai');
    const file = path.join(temporary, state.owner, 'provider-group-fast-policy.json');
    const timestamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, timestamp, timestamp);
    const stop = runtime.startGroupFastPolicySync();
    const attempts = (device: string) =>
      state.calls.filter((call) => call.device === device && call.command.op === 'caps').length;
    let count = confirmed ? 2 : 1;
    const healthyAttempts = confirmed ? 2 : 1;
    let totalElapsed = 0;
    try {
      for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
        totalElapsed += delay;
        // Drain each poll's real filesystem work before advancing to the next.
        for (let elapsed = 5_000; elapsed < delay; elapsed += 5_000) {
          await vi.advanceTimersByTimeAsync(5_000);
          await runtime.syncGroupFastPolicy('openai');
          expect(attempts('one')).toBe(count);
        }
        await vi.advanceTimersByTimeAsync(5_000);
        await runtime.syncGroupFastPolicy('openai');
        expect(attempts('one')).toBe(++count);
        // Healthy peers refresh their speed cache on the existing sync loop
        // after fifteen minutes; unsuccessful polls before then stay read-only.
        expect(attempts('two')).toBe(healthyAttempts + (totalElapsed < 15 * 60_000 ? 0 : 1));
        if (totalElapsed < 15 * 60_000) expect(fs.statSync(file).mtimeMs).toBe(timestamp.getTime());
        expect(runtime.groupFastPolicyPending('openai')).toBe(!confirmed);
      }
      state.offline.clear();
      await vi.advanceTimersByTimeAsync(300_000);
      await runtime.syncGroupFastPolicy('openai');
      expect(runtime.groupFastPolicyPending('openai')).toBe(false);
      expect(attempts('one')).toBe(count + 1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(attempts('one')).toBe(count + 1);
    } finally {
      stop();
      await runtime.syncGroupFastPolicy('openai');
    }
  });

  it('sends new revisions and removed-member releases immediately despite previous failures', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    state.offline.add('one');
    await runtime.syncGroupFastPolicy('openai');
    const revision = groupFastPolicyStore.outgoing().openai.revision;
    state.config!.allowFast = true;
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.filter(({ device }) => device === 'one')).toHaveLength(2);
    expect(groupFastPolicyStore.outgoing().openai.revision).toBe(revision + 1);
    state.config!.members = state.config!.members.slice(1);
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.filter(({ device }) => device === 'one')).toHaveLength(3);
    expect(groupFastPolicyStore.outgoing().openai.targets.one).toBe(-1);
    state.offline.clear();
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.filter(({ device }) => device === 'one')).toHaveLength(3);
    vi.advanceTimersByTime(5_000);
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls).toContainEqual({
      device: 'one',
      command: { op: 'fast-policy', group: 'openai', allowFast: true, revision: revision + 2 },
    });
    expect(groupFastPolicyStore.outgoing().openai.targets).not.toHaveProperty('one');
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
  });

  it('does not carry failed-peer cooldown into a different owner with the same group and revision', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    state.broken.add('one');
    await runtime.syncGroupFastPolicy('openai');
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.filter(({ device }) => device === 'one')).toHaveLength(1);
    state.owner = `other-${state.owner}`;
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.filter(({ device }) => device === 'one')).toHaveLength(2);
    expect(groupFastPolicyStore.outgoing().openai.targets.two).toBe(1);
  });

  it('coalesces repeated sync requests while the same offline revision is in flight', async () => {
    const caps = blockCapabilitiesRequest();
    // Only one remote endpoint makes the blocked request count unambiguous.
    state.config!.members = state.config!.members.slice(0, 1);
    state.offline.add('one');
    const pending = [runtime.syncGroupFastPolicy('openai')];
    try {
      // The request starts after durable writes and lock release; wait for that
      // event under the test deadline, without a shorter wall-clock poll.
      await Promise.race([caps.started, pending[0]]);
      expect(state.calls).toHaveLength(1);
      pending.push(...Array.from({ length: 5 }, () => runtime.syncGroupFastPolicy('openai')));
      caps.release();
      await Promise.all(pending);
      expect(state.calls).toHaveLength(1);
      expect(runtime.groupFastPolicyPending('openai')).toBe(true);
    } finally {
      caps.release();
      await Promise.all(pending);
    }
  });

  it('reports a changed setting as pending before it has been sent to executors', async () => {
    await runtime.syncGroupFastPolicy('openai');
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
    state.config!.allowFast = true;
    expect(runtime.groupFastPolicyPending('openai')).toBe(true);
  });

  it('still applies a newer setting requested while an earlier revision is in flight', async () => {
    const caps = blockCapabilitiesRequest();
    state.config!.members = state.config!.members.slice(0, 1);
    const pending = [runtime.syncGroupFastPolicy('openai')];
    try {
      await Promise.race([caps.started, pending[0]]);
      expect(state.calls).toHaveLength(1);
      state.config!.allowFast = true;
      pending.push(runtime.syncGroupFastPolicy('openai'));
      caps.release();
      await Promise.all(pending);
      expect(
        state.calls
          .filter(({ command }) => command.op === 'fast-policy')
          .map(({ command }) => command.allowFast),
      ).toEqual([false, true]);
      expect(runtime.groupFastPolicyPending('openai')).toBe(false);
    } finally {
      caps.release();
      await Promise.all(pending);
    }
  });

  it('intersects a relay source with the executor local group and releases it even without a local member', async () => {
    const relay = 'abcdefghijklmnop';
    const task = hostSessionIdFor(`upstream\0relay:${relay}`, 'task');
    await groupFastPolicyStore.receive(
      'upstream',
      {
        group: 'outer',
        revision: 1,
        allowFast: true,
        binding: { sessionId: 'task', relay },
      },
      'self',
      () => {},
    );
    await runtime.bindLocalHostedGroupFastPolicy('openai', task);
    expect(groupFastPolicyStore.allows(task)).toBe(false);
    state.config!.allowFast = true;
    await runtime.syncGroupFastPolicy('openai');
    expect(groupFastPolicyStore.allows(task)).toBe(true);
    await groupFastPolicyStore.receive(
      'upstream',
      { group: 'outer', revision: 2, allowFast: false },
      'self',
      () => {},
    );
    expect(groupFastPolicyStore.allows(task)).toBe(false);
  });

  it('keeps offline and old executors pending, retries after recovery, and releases removed members with a newer revision', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    state.old.add('one');
    state.offline.add('two');
    await runtime.syncGroupFastPolicy('openai');
    expect(runtime.groupFastPolicyPending('openai')).toBe(true);
    state.old.clear();
    state.offline.clear();
    vi.advanceTimersByTime(5_000);
    await runtime.syncGroupFastPolicy('openai');
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
    const revision = groupFastPolicyStore.outgoing().openai.revision;
    state.config!.members = state.config!.members.slice(1);
    state.calls = [];
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls).toContainEqual({
      device: 'one',
      command: expect.objectContaining({
        op: 'fast-policy',
        allowFast: true,
        revision: revision + 1,
      }),
    });
    expect(state.calls).toContainEqual({
      device: 'two',
      command: expect.objectContaining({
        op: 'fast-policy',
        allowFast: false,
        revision: revision + 1,
      }),
    });
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
  });

  it('does not grant a direct route before an old executor can enforce a prohibition', async () => {
    state.old.add('one');
    await expect(
      runtime.bindGroupFastPolicy({
        group: 'openai',
        deviceId: 'one',
        sessionId: 'task',
        controllerDeviceId: 'consumer',
      }),
    ).rejects.toThrow('REMOTE_AGENT_PEER_TOO_OLD');
    state.config!.allowFast = true;
    await expect(
      runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' }),
    ).resolves.toBeUndefined();
    await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task',
      providerShareGuest: { shareId: 'share', memberId: 'member', guestDeviceId: 'laptop' } }))
      .rejects.toThrow('REMOTE_AGENT_PEER_TOO_OLD');
  });

  it('binds an owner-approved direct guest task to the group Fast prohibition', async () => {
    const guest = { shareId: 'share', memberId: 'member', guestDeviceId: 'laptop' };
    const command = { group: 'openai', revision: 1, allowFast: false,
      binding: { sessionId: 'task', providerShareGuest: guest } };
    await expect(runtime.receiveGroupFastPolicy('owner', command)).rejects.toThrow('REMOTE_AGENT_INVALID');
    state.pair = { ownerDeviceId: 'owner', executorDeviceId: 'self',
      generation: randomUUID(), expiresAt: Date.now() + 60_000 };
    await expect(runtime.receiveGroupFastPolicy('another-owner', command)).rejects.toThrow('REMOTE_AGENT_INVALID');
    await runtime.receiveGroupFastPolicy('owner', command);
    const task = hostSessionIdFor(providerShareGuestPeer('share', 'member', 'laptop'), 'task');
    expect(groupFastPolicyStore.allows(task)).toBe(false);
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'task')).toBe(false);
    expect(state.check).toHaveBeenLastCalledWith({ ...guest, executorDeviceId: 'self' });
    // A previous task lease cannot substitute for a current server authorization.
    state.pair.expiresAt = Date.now() - 1;
    await expect(runtime.receiveGroupFastPolicy('owner', { ...command, revision: 2, allowFast: true }))
      .rejects.toThrow('REMOTE_AGENT_INVALID');
    expect(groupFastPolicyStore.allows(task)).toBe(false);
  });

  it('reports an unreachable executor as unavailable, without marking it as an old version', async () => {
    state.offline.add('one');
    await expect(
      runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' }),
    ).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });

  it('normalizes thrown transport errors so automatic group selection can try another member', async () => {
    state.broken.add('one');
    await expect(
      runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' }),
    ).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  });

  it('forgets an acknowledged release and does not contact that removed member on later toggles', async () => {
    await runtime.syncGroupFastPolicy('openai');
    state.config!.members = state.config!.members.slice(1);
    await runtime.syncGroupFastPolicy('openai');
    expect(groupFastPolicyStore.outgoing().openai.targets).not.toHaveProperty('one');
    state.offline.add('one');
    state.calls = [];
    state.config!.allowFast = true;
    await runtime.syncGroupFastPolicy('openai');
    expect(state.calls.some(({ device }) => device === 'one')).toBe(false);
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
  });

  it('shows local native failures as pending instead of acknowledging the whole group', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    state.config!.members.push({
      key: 'local',
      kind: 'local',
      agentDeviceId: null,
      providerId: 'openai',
      limit: 10,
      weight: 1,
      paused: false,
    });
    state.notify.mockRejectedValue(Error('native busy'));
    await expect(runtime.syncGroupFastPolicy('openai')).rejects.toThrow('native busy');
    expect(runtime.groupFastPolicyPending('openai')).toBe(true);
    state.notify.mockResolvedValue(undefined);
    vi.advanceTimersByTime(5_000);
    await runtime.syncGroupFastPolicy('openai');
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
  });

  it('does not touch custom API groups or their discovery/refresh paths', async () => {
    state.subscription = false;
    await runtime.syncGroupFastPolicy('openai');
    await runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'task' });
    expect(state.calls).toEqual([]);
    expect(runtime.groupFastPolicyPending('openai')).toBe(false);
    expect(
      fs.existsSync(path.join(temporary, state.owner, 'provider-group-fast-policy.json')),
    ).toBe(false);
  });
});

// Unit / real O allocation + M delegation + usageStore. Existing budget tests
// change policy after publication; hold the durable commit to exercise F4's
// missing post-await admission, including rollback restoration of a previous lease.
describe('direct commit admission races', () => {
  // Unit: a known permission change during durable commit is an authorization
  // denial, not an unknown executor fault; the failed grant must not survive.
  it.each(['caps', 'commit'] as const)('reports a pinned permission change during %s without installing a usable lease', async boundary => {
    await installDirectHost();
    if (boundary === 'caps') {
      const { RemoteAgentRunClient } = await import('../../remote-agent/controller/runClient.js');
      const readCaps = RemoteAgentRunClient.caps;
      vi.spyOn(RemoteAgentRunClient, 'caps').mockImplementation(async (...args) => {
        const caps = await readCaps(...args);
        state.delegatedAllowed = false;
        return caps;
      });
    } else {
      const commit = state.usage!.commitDirectReceiptRoute.bind(state.usage!);
      vi.spyOn(state.usage!, 'commitDirectReceiptRoute').mockImplementation(async input => {
        await commit(input);
        state.delegatedAllowed = false;
      });
    }
    await expect(state.hostDeps!.directGuestExecution!.allocate(guestPeer, {
      op: 'allocate', sessionId: 'pinned-commit', agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'one',
    })).rejects.toThrow('[SHARED_TASK_RECOVERY_denied] [SHARED_TASK_STAGE_authorization]');
    expect(delegation.delegatedProviderShareTaskAccess(guestPeer, 'pinned-commit')).toBeNull();
    expect(state.usage!.listActiveDirectReceiptRoutes(state.owner)).toEqual([]);
  });
  it.each(['new', 'restore'] as const)('rejects a budget enabled during %s commit and retires that generation', async (stage) => {
    await installDirectHost();
    if (stage === 'restore') expect(await allocate('commit-race')).not.toBeNull();
    const commit = state.usage!.commitDirectReceiptRoute.bind(state.usage!);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let commits = 0;
    vi.spyOn(state.usage!, 'commitDirectReceiptRoute').mockImplementation(async (input) => {
      if (stage === 'restore' && ++commits === 1) throw new Error('injected first commit failure');
      entered();
      await gate;
      await commit(input);
    });
    const request = allocate('commit-race');
    try {
      // An early return never reaches the commit fixture. Report that failure
      // directly instead of leaving the test waiting for an unreachable gate.
      const reachedCommit = await Promise.race([ready.then(() => true), request.then(() => false)]);
      expect(reachedCommit, `Expected ${stage} allocation to reach its commit gate`).toBe(true);
      state.delegatedAllowed = false;
      state.modelChanged!();
    } finally {
      release();
    }
    expect(await request).toBeNull();
    expect(delegation.delegatedProviderShareTaskAccess(guestPeer, 'commit-race')).toBeNull();
    await vi.waitFor(() => expect(state.usage!.listActiveDirectReceiptRoutes(state.owner)).toEqual([]));
    expect(state.pair).toBeNull();
  });
  it('revokes only the failed model generation while an allowed sibling keeps its pair', async () => {
    await installDirectHost();
    const sibling = await allocate('sibling');
    expect(sibling).not.toBeNull();
    const access = (await import('../../device-link/remoteModelAccess.js')).remoteModelAccess;
    const commit = state.usage!.commitDirectReceiptRoute.bind(state.usage!);
    vi.spyOn(state.usage!, 'commitDirectReceiptRoute').mockImplementation(async (input) => {
      vi.spyOn(access, 'allowsDelegatedExecution').mockImplementation((_provider, model) => model !== 'gpt-6');
      state.modelChanged!();
      await commit(input);
    });
    const result = await state.hostDeps!.directGuestExecution!.allocate(guestPeer,
      { op: 'allocate', sessionId: 'failed-model', agentKind: 'codex', model: 'gpt-6' });
    expect(result).toBeNull();
    expect(delegation.delegatedProviderShareTaskAccess(guestPeer, 'failed-model')).toBeNull();
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, 'sibling')).toBe(true);
    expect(delegation.delegatedProviderShareReceiptAuthority(guestPeer, 'sibling')?.generation).toBe(sibling!.generation);
    expect(state.pair).not.toBeNull();
    expect(state.usage!.listActiveDirectReceiptRoutes(state.owner).map((route) => route.sessionId)).toEqual(['sibling']);
  });
});

// A post-commit check must compare the freshly restored generation, not g1.
it('restores the previous authorized model after one failed renewal commit', async () => {
  await installDirectHost();
  const first = await allocate('renewal');
  expect(first).not.toBeNull();
  const commit = state.usage!.commitDirectReceiptRoute.bind(state.usage!);
  vi.spyOn(state.usage!, 'commitDirectReceiptRoute')
    .mockRejectedValueOnce(new Error('injected new model commit failure'))
    .mockImplementation(commit);
  expect(await state.hostDeps!.directGuestExecution!.allocate(guestPeer,
    { op: 'allocate', sessionId: 'renewal', agentKind: 'codex', model: 'gpt-6' })).toBeNull();
  expect(delegation.delegatedProviderShareModelAllowed(guestPeer, 'gpt-5', 'renewal')).toBe(true);
  expect(delegation.delegatedProviderShareModelAllowed(guestPeer, 'gpt-6', 'renewal')).toBe(false);
  const rows = state.usage!.listActiveDirectReceiptRoutes(state.owner);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ sessionId: 'renewal', model: 'gpt-5' });
  expect(rows[0].generation).not.toBe(first!.generation);
});

// Unit: a same-model renewal may change the receipt generation while preserving
// the standby scope. A failed journal commit must still allow the prepared fallback.
it('restores standby authority after one failed same-model renewal commit', async () => {
  state.agentNetStandby = true;
  await installDirectHost();
  const sourceSessionId = randomUUID();
  expect(await allocate(sourceSessionId)).toMatchObject({ deviceId: 'one' });
  const commit = state.usage!.commitDirectReceiptRoute.bind(state.usage!);
  vi.spyOn(state.usage!, 'commitDirectReceiptRoute').mockRejectedValueOnce(new Error('injected commit failure')).mockImplementation(commit);
  expect(await allocate(sourceSessionId)).toBeNull();
  const admissionId = randomUUID();
  await expect(delegation.admitAgentNetProviderStandby(guestPeer, {
    op: 'standby-admit', sourceSessionId, sessionId: 'after-rollback', admissionId, agentKind: 'codex', model: 'gpt-5',
  }, async () => new Map())).resolves.toMatchObject({ generation: admissionId });
});

// Unit: regression for production cooker02 directRoutes>=512 lockup.
// Verifies immediate expired-route purge before capacity check, rate-limited
// redacted WARN on real saturation, and default headroom > 512 active routes.
describe('directRoutes capacity governance and observability', () => {
  // Unit: conflict integration between #14319 fallback and upstream standby caps.
  // Real allocate() + ledger: one failed executor followed by a healthy one must
  // release the failed attempt's reservation so a later task can use its capacity.
  // Existing tests cover failure without fallback, not reservation ownership across attempts.
  it('releases standby headroom on a failed attempt before switching executors', async () => {
    state.agentNetStandby = true;
    state.direct = true;
    state.usage = createProviderShareUsageStore(usageFile());
    await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
      directRouteLimits: { maxStandbyRoutesPerExecutor: 1 },
    });
    state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
      const member = state.config!.members.find(m => m.kind === 'device' && !exclude?.has(m.key));
      return member ? { kind: 'member', agentDeviceId: member.agentDeviceId,
        providerId: member.providerId, memberKey: member.key, sameAccount: true } : { kind: 'unavailable' };
    });
    let failOne = true;
    state.check.mockImplementation(async () => {
      if (failOne && state.pair?.executorDeviceId === 'one') {
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed');
      }
      return state.pair ? { active: true, ...state.pair, proofId: 'test-signed' } : { active: false };
    });
    const prepare = () => state.hostDeps!.directGuestExecution!.allocate(guestPeer,
      { op: 'standby-prepare', sessionId: randomUUID(), agentKind: 'codex', model: 'gpt-5' });
    expect(await prepare()).toMatchObject({ deviceId: 'two', standby: true });
    failOne = false;
    expect(await prepare(), JSON.stringify(state.warnings)).toMatchObject({ deviceId: 'one', standby: true });
    // Both executors now hold their single standby slot: a third cannot bypass the cap.
    expect(await prepare()).toBeNull();
  });

  it('purges expired routes before rejecting and emits rate-limited redacted WARN only when truly full', async () => {
    const baseTime = Date.now();
    let clock = baseTime;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      state.direct = true;
      state.usage = createProviderShareUsageStore(usageFile());
      await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
      installRemoteAgentHost({
        userDataDir: path.join(temporary, state.owner),
        getMaker: () => { throw Error('Allocation must not start an agent on O'); },
        directRouteLimits: { maxRoutes: 3, maxStandbyRoutes: 2 },
      });
      const direct = state.hostDeps!.directGuestExecution!;

      state.leaseTtlMs = 5_000;
      const expiring = await allocate('expiring-1');
      expect(expiring).toMatchObject({ deviceId: 'one' });
      state.leaseTtlMs = 30 * 60_000;
      expect(await allocate('live-2')).toMatchObject({ deviceId: 'one' });
      expect(await allocate('live-3')).toMatchObject({ deviceId: 'one' });

      // Advance past expiring-1's TTL without waiting for the 60s sweep; allocation
      // must purge expiring-1 synchronously to free capacity immediately, AND still
      // enqueue a generation-fenced async revoke so forward clock skew on O cannot
      // leave M's monotonic lease unrevoked.
      clock = baseTime + 6_000;
      expect(await allocate('live-4')).toMatchObject({ deviceId: 'one' });
      await vi.waitFor(() => expect(state.delegateCalls.some(c =>
        c.op === 'delegate' && c.action === 'revoke' && c.sessionId === 'expiring-1'
        && c.generation === expiring!.generation)).toBe(true));
      expect(state.delegateCalls.some(c =>
        c.op === 'delegate' && c.action === 'revoke' && c.sessionId !== 'expiring-1')).toBe(false);
      expect(state.warnings.filter(([msg]) => msg === 'provider group direct route table is full')).toHaveLength(0);

      // All 3 slots are now genuinely live; a 4th distinct route must fail with
      // capacity and log a structured, redacted WARN with rate-limiting.
      await expect(direct.allocate(guestPeer, {
        op: 'allocate', sessionId: 'overflow-1', agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'one',
      })).rejects.toThrow(/\[REMOTE_AGENT_BUSY\] \[SHARED_TASK_RECOVERY_capacity\] \[SHARED_TASK_STAGE_allocation\]/);
      const firstWarns = state.warnings.filter(([msg]) => msg === 'provider group direct route table is full');
      expect(firstWarns).toHaveLength(1);
      expect(firstWarns[0][1]).toEqual({
        stage: 'allocation',
        reason: 'capacity',
        op: 'allocate',
        activeCount: 3,
        expiredPurged: 0,
        standbyCount: 0,
        limit: 3,
        suppressed: 0,
      });
      // Redaction check: never leak guest peer, shareId, memberId, or sessionId.
      expect(JSON.stringify(firstWarns[0])).not.toMatch(/laptop|overflow-1|member|share:/);

      // Repeat within 30s window is suppressed; next rejection after 30s reports suppressed count.
      expect(await allocate('overflow-2')).toBeNull();
      expect(state.warnings.filter(([msg]) => msg === 'provider group direct route table is full')).toHaveLength(1);
      clock += 31_000;
      expect(await allocate('overflow-3')).toBeNull();
      const afterWindow = state.warnings.filter(([msg]) => msg === 'provider group direct route table is full');
      expect(afterWindow).toHaveLength(2);
      expect(afterWindow[1][1]).toMatchObject({ activeCount: 3, limit: 3, suppressed: 1 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  // Unit: standby-prepare must enforce per-executor standby headroom so standby
  // anchors cannot fill an executor M's shared MAX_LEASES (512) and starve primary tasks.
  it('caps standby-prepare per executor while preserving primary allocation headroom on that executor', async () => {
    state.agentNetStandby = true;
    state.direct = true;
    state.config = {
      ...state.config!,
      members: state.config!.members.filter(m => m.agentDeviceId === 'one'),
    };
    state.usage = createProviderShareUsageStore(usageFile());
    await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
      directRouteLimits: { maxRoutes: 10, maxStandbyRoutes: 4, maxStandbyRoutesPerExecutor: 1 },
    });
    const direct = state.hostDeps!.directGuestExecution!;
    const task = { agentKind: 'codex' as const, model: 'gpt-5' };

    expect(await direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() }))
      .toMatchObject({ deviceId: 'one', standby: true });
    // Second standby on the same sole executor hits per-executor headroom and refuses cleanly.
    expect(await direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() })).toBeNull();
    const standbyWarns = state.warnings.filter(([msg]) => msg === 'provider group executor standby headroom reached');
    expect(standbyWarns).toHaveLength(1);
    expect(standbyWarns[0][1]).toMatchObject({
      stage: 'allocation',
      reason: 'standby_executor_capacity',
      perExecutorLimit: 1,
      suppressed: 0,
    });
    // Primary allocation on the same executor must still succeed.
    expect(await allocate('primary-after-standby-cap')).toMatchObject({ deviceId: 'one' });

    // Simulate O restarting with an empty in-memory directRoutes map while the durable
    // receipt ledger still holds the unexpired standby grant; standby headroom must stay enforced.
    const delegateCallsBeforeRestart = state.delegateCalls.length;
    disposeRemoteAgentHost();
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
      directRouteLimits: { maxRoutes: 10, maxStandbyRoutes: 4, maxStandbyRoutesPerExecutor: 1 },
    });
    const restartedDirect = state.hostDeps!.directGuestExecution!;
    expect(await restartedDirect.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() })).toBeNull();
    expect(state.delegateCalls).toHaveLength(delegateCallsBeforeRestart);
    expect(await restartedDirect.allocate(guestPeer, {
      op: 'allocate', ...task, sessionId: 'primary-after-restart',
    })).toMatchObject({ deviceId: 'one' });
  });

  // Unit: concurrent distinct allocations arriving when only 1 directRoutes slot
  // remains must reserve that slot synchronously before the first await so the
  // second call fails closed without overshooting maxRoutes, and a failed
  // allocation must release its reservation cleanly.
  it('reserves direct-route slots before awaiting allocation and releases on failure', async () => {
    state.direct = true;
    state.usage = createProviderShareUsageStore(usageFile());
    await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
      directRouteLimits: { maxRoutes: 2, maxStandbyRoutes: 1 },
    });
    const direct = state.hostDeps!.directGuestExecution!;
    const task = { agentKind: 'codex' as const, model: 'gpt-5' };

    // Occupy 1 of 2 slots so exactly 1 slot remains free.
    expect(await allocate('existing-1')).toMatchObject({ deviceId: 'one' });

    // Gate plan() so the first concurrent allocation pauses after reserving the last slot.
    let releaseFirstPlan!: () => void;
    const firstPlanGate = new Promise<void>(resolve => { releaseFirstPlan = resolve; });
    let firstPlanEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { firstPlanEntered = resolve; });
    let planCalls = 0;
    state.plan.mockImplementation(async () => {
      planCalls += 1;
      firstPlanEntered();
      await firstPlanGate;
      return { kind: 'member', agentDeviceId: 'one', providerId: 'openai', memberKey: 'device:one:openai', sameAccount: true };
    });

    // Fail the first allocation during grant to verify the reserved slot is released in finally.
    state.failGrant = true;
    const first = direct.allocate(guestPeer, { op: 'allocate', ...task, sessionId: 'race-fail-a' });
    await firstEntered;
    await expect(direct.allocate(guestPeer, {
      op: 'allocate', ...task, sessionId: 'race-overflow-b', preferredExecutorDeviceId: 'one',
    })).rejects.toThrow(/\[REMOTE_AGENT_BUSY\] \[SHARED_TASK_RECOVERY_capacity\] \[SHARED_TASK_STAGE_allocation\]/);
    expect(planCalls).toBe(1);
    const fullWarns = state.warnings.filter(([msg]) => msg === 'provider group direct route table is full');
    expect(fullWarns).toHaveLength(1);
    expect(fullWarns[0][1]).toMatchObject({ activeCount: 2, limit: 2, reason: 'capacity' });

    releaseFirstPlan();
    expect(await first).toBeNull();

    // Reservation was released on failure: now run two concurrent allocations with grants
    // succeeding and verify only 1 enters plan() and succeeds while the 2nd is refused.
    state.failGrant = false;
    let releaseSecondPlan!: () => void;
    const secondPlanGate = new Promise<void>(resolve => { releaseSecondPlan = resolve; });
    let secondPlanEntered!: () => void;
    const secondEntered = new Promise<void>(resolve => { secondPlanEntered = resolve; });
    planCalls = 0;
    state.plan.mockImplementation(async () => {
      planCalls += 1;
      secondPlanEntered();
      await secondPlanGate;
      return { kind: 'member', agentDeviceId: 'one', providerId: 'openai', memberKey: 'device:one:openai', sameAccount: true };
    });

    const winner = direct.allocate(guestPeer, { op: 'allocate', ...task, sessionId: 'race-win-a' });
    await secondEntered;
    const loser = direct.allocate(guestPeer, { op: 'allocate', ...task, sessionId: 'race-lose-b' });
    expect(await loser).toBeNull();
    expect(planCalls).toBe(1);
    releaseSecondPlan();
    expect(await winner).toMatchObject({ deviceId: 'one' });
  });

  // Unit: concurrent standby-prepare calls that pass plan() together must still
  // honor maxStandbyRoutesPerExecutor via synchronous in-flight reservation, and
  // a failed grant must release its reservation so later standby-prepare succeeds.
  it('prevents concurrent standby-prepare races from exceeding per-executor headroom and releases on failure', async () => {
    state.agentNetStandby = true;
    state.direct = true;
    state.config = {
      ...state.config!,
      members: state.config!.members.filter(m => m.agentDeviceId === 'one'),
    };
    state.usage = createProviderShareUsageStore(usageFile());
    await state.usage.reconcileMemberGenerations(state.owner, 'self', ownedShareSnapshot()!);
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
      directRouteLimits: { maxRoutes: 10, maxStandbyRoutes: 4, maxStandbyRoutesPerExecutor: 1 },
    });
    const direct = state.hostDeps!.directGuestExecution!;
    const task = { agentKind: 'codex' as const, model: 'gpt-5' };

    // Hold both concurrent plan() calls so both pass the pre-plan check before either
    // commits; synchronous post-plan reservation must admit only 1 and reject the 2nd.
    let releasePlans!: () => void;
    const planGate = new Promise<void>(resolve => { releasePlans = resolve; });
    let planEntered = 0;
    let bothPlanned!: () => void;
    const twoPlansEntered = new Promise<void>(resolve => { bothPlanned = resolve; });
    state.plan.mockImplementation(async () => {
      planEntered += 1;
      if (planEntered === 2) bothPlanned();
      await planGate;
      return { kind: 'member', agentDeviceId: 'one', providerId: 'openai', memberKey: 'device:one:openai', sameAccount: true };
    });

    // First verify failure path releases the in-flight reservation cleanly.
    state.failGrant = true;
    const failingA = direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() });
    const failingB = direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() });
    await twoPlansEntered;
    releasePlans();
    expect(await Promise.all([failingA, failingB])).toEqual([null, null]);

    // Now re-run two concurrent standby-prepare requests with grants succeeding:
    // exactly 1 must succeed and the 2nd must be rejected at the per-executor cap.
    state.failGrant = false;
    let releaseSecondPlans!: () => void;
    const secondPlanGate = new Promise<void>(resolve => { releaseSecondPlans = resolve; });
    let secondEntered = 0;
    let bothSecondPlanned!: () => void;
    const twoSecondEntered = new Promise<void>(resolve => { bothSecondPlanned = resolve; });
    state.plan.mockImplementation(async () => {
      secondEntered += 1;
      if (secondEntered === 2) bothSecondPlanned();
      await secondPlanGate;
      return { kind: 'member', agentDeviceId: 'one', providerId: 'openai', memberKey: 'device:one:openai', sameAccount: true };
    });

    const raceA = direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() });
    const raceB = direct.allocate(guestPeer, { op: 'standby-prepare', ...task, sessionId: randomUUID() });
    await twoSecondEntered;
    releaseSecondPlans();
    const outcomes = await Promise.all([raceA, raceB]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(outcomes.filter(item => item === null)).toHaveLength(1);
  });

  it('allocates more than 512 concurrent directRoutes under default production limits', async () => {
    state.direct = true;
    state.skipExecutorDelegate = true;
    state.supportsFastCache = true;
    // In-memory ledger stub avoids 1,000+ NTFS write/rename cycles in unit tests while
    // exercising service.ts's real default directRoutes capacity ceiling.
    const routes = new Map<string, any>();
    const locations = new Map<string, any>();
    state.usage = {
      memberGenerationReady: () => true,
      findDirectTaskLocation: (id: any) => locations.get(id.sessionId) ?? null,
      pendingDirectCleanupFor: () => null,
      listActiveDirectReceiptRoutes: () => [...routes.values()],
      registerDirectReceiptRoute: async (route: any) => {
        routes.set(`${route.sessionId}:${route.generation}`, { ...route, createdAt: Date.now() });
        return 1;
      },
      commitDirectReceiptRoute: async (route: any) => {
        const key = `${route.sessionId}:${route.generation}`;
        const saved = { ...routes.get(key), committedAt: Date.now() };
        routes.set(key, saved);
        if (!saved.standbyOnly) locations.set(route.sessionId, saved);
      },
      markDirectReceiptRouteRevoked: async (route: any) => { routes.delete(`${route.sessionId}:${route.generation}`); },
      flush: async () => {},
    } as unknown as ProviderShareUsageStore;
    installRemoteAgentHost({
      userDataDir: path.join(temporary, state.owner),
      getMaker: () => { throw Error('Allocation must not start an agent on O'); },
    });
    for (let i = 0; i < 520; i++) {
      const result = await allocate(`large-group-${i}`);
      expect(result, `allocation ${i} should succeed above old 512 ceiling`).toMatchObject({ deviceId: 'one' });
    }
    expect(state.warnings.filter(([msg]) => msg === 'provider group direct route table is full')).toHaveLength(0);
  });
});

// Production 2026-11-30 (`cooker02` 161× REMOTE_AGENT_UNAVAILABLE), unit:
// unpinned direct allocation previously failed on the first broken executor with
// no same-allocation fallback, while transport failures must stay scoped to one
// allocation (no cross-guest cooldown), honor `autoSwitch`, and never fan out on
// server/executor/rollback rate limits or owner-local errors.
it('falls back across physical computers within one allocation without imposing cross-allocation cooldown', async () => {
  // Computer `one` has two provider members; failing on `one` must skip both
  // members on `one` and fall back directly to healthy computer `two`.
  state.config = {
    strategy: 'expiring',
    autoSwitch: true,
    allowFast: false,
    members: [
      { key: 'device:one:openai', kind: 'device', agentDeviceId: 'one', providerId: 'openai', limit: 10, weight: 1, paused: false },
      { key: 'device:one:openai-2', kind: 'device', agentDeviceId: 'one', providerId: 'openai-2', limit: 10, weight: 1, paused: false },
      { key: 'device:two:openai', kind: 'device', agentDeviceId: 'two', providerId: 'openai', limit: 10, weight: 1, paused: false },
    ],
  };
  await installDirectHost();
  const plannedMembers: string[] = [];
  state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
    const member = state.config!.members.find((m) => m.kind === 'device' && !exclude?.has(m.key));
    if (!member) return { kind: 'unavailable' };
    plannedMembers.push(member.key);
    return { kind: 'member', agentDeviceId: member.agentDeviceId, providerId: member.providerId,
      memberKey: member.key, sameAccount: true };
  });
  let failOne = true;
  state.check.mockImplementation(async () => {
    if (failOne && state.pair?.executorDeviceId === 'one') {
      throw new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed');
    }
    return state.pair ? { active: true, ...state.pair } : { active: false };
  });

  const first = await allocate('fallback-task-1');
  expect(first).toMatchObject({ deviceId: 'two' });
  expect(plannedMembers).toEqual(['device:one:openai', 'device:two:openai']);

  // Once `one` recovers, an independent allocation can immediately use `one` again
  // (transport/start failures stay scoped to one allocation per guestRelay failurePolicy).
  failOne = false;
  const second = await allocate('fallback-task-2');
  expect(second).toMatchObject({ deviceId: 'one' });
  expect(plannedMembers).toEqual(['device:one:openai', 'device:two:openai', 'device:one:openai']);
});

it('honors disabled autoSwitch and rechecks autoSwitch between fallback attempts', async () => {
  await installDirectHost();
  const plannedDevices: string[] = [];
  state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
    const candidate = (['one', 'two'] as const).find((device) => !exclude?.has(`device:${device}:openai`));
    if (!candidate) return { kind: 'unavailable' };
    plannedDevices.push(candidate);
    return { kind: 'member', agentDeviceId: candidate, providerId: 'openai',
      memberKey: `device:${candidate}:openai`, sameAccount: true };
  });
  state.check.mockRejectedValue(new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed'));

  // 1. autoSwitch disabled up front: never falls back to `two`.
  state.config!.autoSwitch = false;
  expect(await allocate('autoswitch-off-1')).toBeNull();
  expect(plannedDevices).toEqual(['one']);

  // 2. autoSwitch turned off mid-attempt: stops before trying `two`.
  state.config!.autoSwitch = true;
  state.check.mockImplementationOnce(async () => {
    state.config!.autoSwitch = false;
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed');
  });
  expect(await allocate('autoswitch-off-2')).toBeNull();
  expect(plannedDevices).toEqual(['one', 'one']);
});

// Unit / real direct allocator: O must stop after the bounded denial sent by M,
// even with a healthy second executor. Older tests covered rate limits only.
it.each(['binding-check', 'caps', 'fast-policy'] as const)(
  'does not grant another executor after %s reports access denied', async (phase) => {
  await installDirectHost();
  const plannedDevices: string[] = [];
  state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
    const candidate = ['one', 'two'].find(device => !exclude?.has(`device:${device}:openai`));
    if (!candidate) return { kind: 'unavailable' };
    plannedDevices.push(candidate);
    return { kind: 'member', agentDeviceId: candidate, providerId: 'openai',
      memberKey: `device:${candidate}:openai`, sameAccount: true };
  });
  if (phase === 'binding-check') {
    state.check.mockRejectedValueOnce(new Error('[REMOTE_AGENT_ACCESS_DENIED] remote agent request denied'));
  } else {
    state.invokeRefusal = phase;
  }
  expect(await allocate('owner-denied')).toBeNull();
  expect(plannedDevices).toEqual(['one']);
  expect(state.grants).toBe(1);
});

it('does not suppress an explicit binding denial on a cache-capable executor', async () => {
  state.supportsFastCache = true;
  state.invokeRefusal = 'fast-policy';
  await expect(runtime.bindGroupFastPolicy({ group: 'openai', deviceId: 'one', sessionId: 'denied-binding',
    providerShareGuest: { shareId: 'share', memberId: 'member', guestDeviceId: 'laptop' },
  })).rejects.toThrow('[REMOTE_AGENT_ACCESS_DENIED]');
});

it('does not retry another executor on server/executor/rollback rate-limit, owner storage failure, or pinned failure', async () => {
  await installDirectHost();
  const plannedDevices: string[] = [];
  state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
    const candidate = (['one', 'two'] as const).find((device) => !exclude?.has(`device:${device}:openai`));
    if (!candidate) return { kind: 'unavailable' };
    plannedDevices.push(candidate);
    return { kind: 'member', agentDeviceId: candidate, providerId: 'openai',
      memberKey: `device:${candidate}:openai`, sameAccount: true };
  });

  // 1. Owner-side server 429 during grantProviderShareDelegation must stop immediately.
  state.failGrantError = Object.assign(new Error('rate limited'), { status: 429 });
  expect(await allocate('server-429-task')).toBeNull();
  expect(plannedDevices).toEqual(['one']);
  expect(state.grants).toBe(1);
  state.failGrantError = undefined;

  // 2. Executor-side 429 (`[REMOTE_AGENT_RATE_LIMITED]`) during delegation check must NOT fan out.
  state.check.mockRejectedValueOnce(new Error('[REMOTE_AGENT_RATE_LIMITED] remote agent request rate limited'));
  expect(await allocate('executor-429-task')).toBeNull();
  expect(plannedDevices).toEqual(['one', 'one']);
  expect(state.grants).toBe(2);

  // 3. Rate-limited rollback (`revokeProviderShareDelegation` returning status 429) must stop fallback immediately.
  state.check.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed'));
  state.failRevokeError = Object.assign(new Error('rate limited'), { status: 429 });
  expect(await allocate('rollback-429-task')).toBeNull();
  expect(plannedDevices).toEqual(['one', 'one', 'one']);
  expect(state.grants).toBe(3);
  state.failRevokeError = undefined;

  // 4. Owner-local `groupFastPolicyStore.prepare()` error during bind-fast-policy must NOT fan out.
  vi.spyOn(groupFastPolicyStore, 'prepare').mockRejectedValueOnce(new Error('disk full'));
  expect(await allocate('owner-store-error-task')).toBeNull();
  expect(plannedDevices).toEqual(['one', 'one', 'one', 'one']);
  expect(state.grants).toBe(4);

  // 5. Pinned executor failure must NOT fall back to `two`.
  state.offline.add('one');
  await expect(state.hostDeps!.directGuestExecution!.allocate(guestPeer, {
    op: 'allocate', sessionId: 'pinned-task', agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'one',
  })).rejects.toThrow();
  expect(plannedDevices).toEqual(['one', 'one', 'one', 'one', 'one']);
});

// Production 2026-12-03 (startup revoke failed on supplier hosts), unit:
// installRemoteAgentHost wired createProviderShareMemberPurger with getSelfDeviceId(),
// which is null before the primary Device Link relay hello ack, whereas startup
// providerShareHost.prepareSnapshot/reconcile already runs with authManager.getDeviceId().
it('purges revoked provider share controllers on startup before Device Link hello assigns selfDeviceId', async () => {
  await installDirectHost();
  state.self = null;
  await expect(state.hostHandler!.purgeControllers!((peer) => peer === guestPeer, false)).resolves.toBeUndefined();
});

// Unit, 2026-12-04 incident (provider-sharing-direct-execution.md): pausing or removing a group
// member must immediately revoke active G->M direct delegations, reject re-allocation on that
// member with `history` recovery, and allow `direct-switch` to hand off to an active sibling.
it.each(['paused', 'removed'] as const)(
  'immediately revokes live direct delegation and hands off via direct-switch when a member is %s',
  async (action) => {
    await installDirectHost();
    state.plan.mockImplementation(async ({ exclude }: { exclude?: Set<string> }) => {
      const members = state.config?.members ?? [];
      const picked = members.find((m) => m.kind === 'device' && !m.paused && !exclude?.has(m.key));
      if (!picked || !picked.agentDeviceId) return { kind: 'unavailable' };
      return { kind: 'member', agentDeviceId: picked.agentDeviceId, providerId: picked.providerId,
        memberKey: picked.key, sameAccount: true };
    });
    const sessionId = `direct-${action}-task`;
    const allocated = await allocate(sessionId);
    expect(allocated?.deviceId).toBe('one');
    expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, sessionId)).toBe(true);

    // Pause or remove `one` from the group and notify the host watcher.
    if (action === 'paused') {
      state.config = {
        ...state.config!,
        members: state.config!.members.map((m) => (m.agentDeviceId === 'one' ? { ...m, paused: true } : m)),
      };
    } else {
      state.config = {
        ...state.config!,
        members: state.config!.members.filter((m) => m.agentDeviceId !== 'one'),
      };
    }
    state.groupChanged?.('openai');
    await vi.waitFor(() => {
      expect(delegation.delegatedProviderShareSessionAllowed(guestPeer, sessionId)).toBe(false);
    });

    // Re-allocating the historical task on the paused/removed executor must fail with `history`
    // recovery so G enters historical switch recovery instead of reusing the disabled member.
    await expect(state.hostDeps!.directGuestExecution!.allocate(guestPeer, {
      op: 'allocate', sessionId, agentKind: 'codex', model: 'gpt-5', preferredExecutorDeviceId: 'one',
    })).rejects.toThrow(/SHARED_TASK_RECOVERY_history/);

    // `direct-switch` issues a switch token moving the guest off `one` onto `two`.
    const switched = await state.hostDeps!.directGuestExecution!.switch(guestPeer, {
      op: 'direct-switch', sessionId,
    });
    expect(typeof switched.token).toBe('string');
    expect(switched.token).toBeTruthy();

    // When no other active member remains, `direct-switch` returns empty (guest stops cleanly).
    state.config = {
      ...state.config!,
      members: state.config!.members.map((m) => ({ ...m, paused: true })),
    };
    const noTarget = await state.hostDeps!.directGuestExecution!.switch(guestPeer, {
      op: 'direct-switch', sessionId: `${sessionId}-none`,
    });
    expect(noTarget.token).toBeUndefined();
  },
);
