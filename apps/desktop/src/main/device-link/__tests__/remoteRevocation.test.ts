import { readFileSync } from 'node:fs';
import { NativePluginUiState } from '../../mcp-apps/nativeState';
import { throwIpcError } from '../../utils/ipcValidate';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { createOrcaRemoteWorkerHost, type OrcaRemoteWorkerHostDeps } from '../../maker-ipc/orcaRemoteWorkerHost';
import { createOrcaTeamService, type OrcaTeamServiceDeps } from '../../maker-ipc/orcaTeamService';
import { remoteAgentInvoker } from '../../remote-agent/controller/runClient';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as deviceLink from '@cindy/device-link';
import { DeviceLinkError, providerShareHostPeer, type InvokeResultPayload } from '@cindy/device-link';
import { routeLinkCloseForReopen } from '../transportTimeoutReopen';
import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink, requiresSessionLink, COMPANION_LINK_NOT_OPEN_MESSAGE, MEMBER_LINK_NOT_OPEN_MESSAGE } from '../linkRecovery';

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const entries = new Set([
  'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke', 'backgroundInvokeDevice', 'backgroundInvokeDeviceLive',
  'openRemoteLink', 'remoteSubscribe', 'remoteUnsubscribe', 'assertRemoteControlTargetEnabled', 'assertRemoteControlTargetEnabledAfterReopen',
  'getRemoteLinkCloseEpoch', 'noteRemoteAccessRevoked', 'hasOutboundControlIntent',
]);
const functions = source.statements.filter(node => ts.isFunctionDeclaration(node) && entries.has(node.name?.text ?? ''));
let inbound!: ts.VariableDeclaration;
function findInbound(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'handleInboundControlFrame') inbound = node;
  ts.forEachChild(node, findInbound);
}
findInbound(source);
const compiled = ts.transpileModule(functions.map(node => node.getText(source).replace(/^export /, ''))
  .concat('const ' + inbound.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function setup(daemon: boolean, supportsOutboundPreSendCheck = true) {
  const revoked = new Set<string>();
  const epochs = new Map<string, number>();
  const settings = { disabledControlDeviceIds: [] as string[], revokedControllers: ['reverse'] };
  const open = vi.fn(async (_peer: string, _payload: unknown, _timeout?: number, options?: { preSend?: () => void }) => {
    options?.preSend?.();
    return { appVersion: '1', allowlistHash: 'test' };
  });
  const invoke = vi.fn(async (_peer: string, _payload: unknown, _timeout?: number, options?: { preSend?: () => void }): Promise<InvokeResultPayload> => {
    options?.preSend?.();
    return { ok: true, result: null };
  });
  const online = vi.fn(async () => {});
  const bridge = { supportsOutboundPreSendCheck, currentConnectionEpoch: 1 };
  const deps = {
    ...deviceLink,
    routeLinkCloseForReopen, primaryPeerRestartObserver: { onLinkClose() {} }, handleProviderMetadataSourcePush() {},
    ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink, requiresSessionLink,
    readDeviceLinkSettings: () => settings, activeOwnerScopeKey: vi.fn(() => 'owner'), isAppSessionBoundaryPending: () => false,
    acceptedHandshakeByPeer: new Map(), openLinkCloseEpochs: epochs, revokedByRemote: revoked, openLinkInFlight: new Map(), peerAccessRevision: 0,
    daemonOutboundLinks: new Set(), isDelegatedToLiveDaemon: () => daemon,
    getActiveRemoteDaemonBridge: () => bridge,
    openOutboundLinkViaRemoteDaemon: open, invokeOutboundViaRemoteDaemon: invoke, closeOutboundLinkViaRemoteDaemon: vi.fn(),
    client: { openLink: open, invoke, isLinkReady: () => false, needsLinkRecovery: () => false, isOutboundExplicitlyClosed: () => false },
    canUpgradeLinkedShareBackgroundLink: () => false, ensureOnlineForRequest: online, assertNotStandby() {}, assertBackgroundLinkAccepted() {}, responsivenessTracker: null,
    invokeProviderMetadataContinuity: (_id: string, _channel: string, _args: unknown[], run: () => unknown) => run(),
    resolveRemoteAgentTargetWhenReady: vi.fn(async (id: string) => id), tryPeerInvoke: async () => null,
    isShareAvailabilityRead: () => false, resolveRemoteInvokeTimeoutMs: () => undefined,
    snapshotSubscriptions: (deviceId: string) => [{ deviceId, topics: ['sessions', 'session:detail'] }],
    sharedTaskTopics: (_id: string, topics: string[]) => topics, replayActiveSubscriptions: vi.fn(), shortDeviceRef: String,
    deviceName: () => 'test', app: { getVersion: () => '1' }, linkOpenCapabilities: () => [], CONTROLLER_CAPABILITIES: [],
    invalidateProviderMetadataContinuity() {}, remoteControlConsent: { peerRevoked() {} },
    remotePluginCallService: { onPeerRevoked() {} }, linkedShareUpgrade: null,
    sshAccessController: null, pluginSyncAccess: { invalidate() {} }, notifyRemotePushChannel() {}, refreshRemoteStatus: vi.fn(), broadcast: vi.fn(),
    DEVICE_LINK_PUSH: { PEER_LINK_REOPENED: 'device-link:peer-link-reopened', ACCESS_REVOKED: 'device-link:access-revoked' }, notifyRemoteLinkClosed() {}, transportTimeoutReopen: { cancel: vi.fn() }, cancelSubscriptionReplay() {},
  };
  const api = new Function(...Object.keys(deps), compiled + ';return { remoteBackgroundInvoke, remoteInvoke, remoteSubscribe, remoteUnsubscribe, openRemoteLink, hasOutboundControlIntent, handleInboundControlFrame };')(...Object.values(deps));
  const read = (id = 'host') => api.remoteBackgroundInvoke(id, 'local-db:sessions:list', []);
  const subscribe = (id = 'host', topics = ['sessions']) => api.remoteSubscribe(id, topics);
  const revoke = () => api.handleInboundControlFrame({ kind: 'link-close', src: 'host', payload: { reason: 'revoked' } });
  return { api, read, subscribe, revoke, revoked, open, invoke, online, settings, deps };
}

it.each(['subscribe', 'invoke'])('retires remote status when daemon %s loses the link without a close event', async operation => {
  const h = setup(true);
  const authority = {}, send = vi.fn();
  const state = new NativePluginUiState({
    owner: () => 'owner', authority: () => authority, send, demand: vi.fn(),
    remoteAvailable: id => h.deps.daemonOutboundLinks.has(id),
  });
  h.deps.refreshRemoteStatus.mockImplementation(() => state.refreshRemote());
  await h.api.openRemoteLink('host');
  const interest = { instanceId: 'plugin', id: 'progress', sessionId: 'task', deviceId: 'host' };
  state.subscribe('view', '1', [interest]);
  const old = state.consumers('plugin')![0];
  expect(state.publish('plugin', interest.id, old, () => ({ title: 'Old' }))).toBe(true);
  await Promise.resolve();
  expect(state.snapshot('view', interest)?.title).toBe('Old');
  h.invoke.mockRejectedValueOnce(Object.assign(new DeviceLinkError('LINK_NOT_OPEN', 'closed'), { inFlight: true }));
  await expect(operation === 'subscribe' ? h.subscribe() : h.api.remoteInvoke('host', 'maker:session:handoff', [{}]))
    .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(send).toHaveBeenLastCalledWith('view', '1', [expect.objectContaining({ state: { visible: false } })]);
  await h.subscribe();
  const current = state.consumers('plugin')![0];
  expect(current.subscriptionId).not.toBe(old.subscriptionId);
  expect(state.snapshot('view', interest)).toBeUndefined();
  expect(state.publish('plugin', interest.id, old, () => ({ title: 'Late' }))).toBe(false);
  expect(state.publish('plugin', interest.id, current, () => ({ title: 'New' }))).toBe(true);
});

const denied = { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } } as const;

const register = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8');
const callbacks = register.slice(register.indexOf('previousProviderReceipt: async'), register.indexOf('closeRuntime: async'));
const archiveWiring = ts.transpileModule('const providers = {' + callbacks + '};', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

async function setupArchive(phase: string) {
  const h = setup(false);
  const owner = {};
  const wiring = {
    remoteAgentInvoker, remoteBackgroundInvoke: h.api.remoteBackgroundInvoke, throwIpcError, isProviderShareAgentDeviceId,
    getCurrentDbClientSnapshot: vi.fn(() => owner), hasPendingRemoteStart: vi.fn(() => false),
    maker: { getSession: vi.fn<() => { agentDeviceId: string; isTurnRunning(): boolean; guardRemoteRunForArchive(): boolean } | undefined>() },
    describeAgentDevice: () => 'Provider PC', log: { warn: vi.fn() },
  };
  const providers: Pick<OrcaRemoteWorkerHostDeps, 'previousProviderReceipt' | 'providerArchive' | 'deviceDisplayName'> =
    new Function(...Object.keys(wiring), archiveWiring + 'return providers;')(...Object.values(wiring));
  const sessionId = 'worker-1';
  const previous = phase === 'previous';
  const closeRuntime = vi.fn();
  const writeRemoteLead = vi.fn();
  const host = createOrcaRemoteWorkerHost({
    getCaller: () => ({ controllerDeviceId: 'lead' }),
    readSession: async () => ({
      status: 'active', workingDir: null, agentKind: 'codex', model: 'test', agentDeviceId: previous ? null : 'host',
      orcaRemoteLead: {
        leadDeviceId: 'lead', leadDeviceName: 'Lead', leadSessionId: 'lead-1', leadTitle: 'Team', workerLabel: 'Worker',
        previousProviderDevices: previous ? ['host'] : [],
      },
    }),
    localRuntimeInstanceId: () => null,
    ...providers,
    closeRuntime, writeRemoteLead, openSession: vi.fn(), withSessionLock: (_id, task) => task(), now: Date.now,
  });
  const prepare = { sessionId, prepare: true };
  h.invoke.mockResolvedValue({ ok: true, result: { sessionId, runId: 'run-1', runtimeClosed: true } });
  const request = phase === 'prepare' ? prepare : await host.archive(prepare);
  h.invoke.mockClear();
  const label = previous ? '先前的供应电脑' : '供应电脑';
  return { h, host, wiring, prepare, request, label, closeRuntime, writeRemoteLead };
}

it.each([
  ['prepare', 'snapshot'], ['confirm', 'snapshot'], ['previous', 'snapshot'],
  ['prepare', 'link'], ['confirm', 'link'], ['previous', 'link'],
  ['prepare', 'starting'], ['confirm', 'starting'],
])('explains a local change before sending Worker archive (%s, %s)', async (phase, change) => {
  const { h, host, wiring, request, label, closeRuntime, writeRemoteLead } = await setupArchive(phase);
  h.deps.resolveRemoteAgentTargetWhenReady.mockImplementationOnce(async device => {
    if (change === 'snapshot') wiring.getCurrentDbClientSnapshot.mockReturnValue({});
    if (change === 'link') h.deps.activeOwnerScopeKey.mockReturnValue('other');
    if (change === 'starting') wiring.hasPendingRemoteStart.mockReturnValue(true);
    return device;
  });
  await expect(host.archive(request)).rejects.toThrow(change === 'starting'
    ? '[WORKER_STATE_CHANGED] Worker 正在启动，请稍后重试归档。'
    : `[UNSUPPORTED_CAPABILITY] Worker 所在电脑的账号已变更，无法向${label}（Provider PC）确认停机，Worker 已保留。请确认两台电脑登录同一账号后重试归档。`);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(closeRuntime).not.toHaveBeenCalled();
  expect(writeRemoteLead).not.toHaveBeenCalled();
});

it.each([
  ['prepare', 'already running'], ['confirm', 'already running'],
  ['prepare', 'during resolution'], ['confirm', 'during resolution'],
])('reports an active Worker on the executor during archive (%s, %s)', async (phase, timing) => {
  const { h, host, wiring, request, closeRuntime, writeRemoteLead } = await setupArchive(phase);
  let running = timing === 'already running';
  wiring.maker.getSession.mockReturnValue({
    agentDeviceId: 'host', isTurnRunning: () => running, guardRemoteRunForArchive: () => true,
  });
  h.deps.resolveRemoteAgentTargetWhenReady.mockClear();
  h.deps.resolveRemoteAgentTargetWhenReady.mockImplementationOnce(async device => {
    running = true;
    return device;
  });
  const service = createOrcaTeamService({
    listWorkersByLead: async () => [{ id: 'w-1', sessionId: 'proxy-1', status: 'done' }],
    isRemoteWorkerSession: async () => true,
    archiveWorkerSession: async () => { await host.archive(request); },
  } as unknown as OrcaTeamServiceDeps);
  await expect(service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1' })).resolves.toEqual({
    ok: false, errorCode: 'WORKER_STATE_CHANGED', message: 'Worker 仍在运行，请稍后重试归档。',
  });
  expect(h.deps.resolveRemoteAgentTargetWhenReady).toHaveBeenCalledTimes(timing === 'already running' ? 0 : 1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(closeRuntime).not.toHaveBeenCalled();
  expect(writeRemoteLead).not.toHaveBeenCalled();
});

it.each(['prepare', 'confirm', 'previous'])('explains locally disabled provider control during Worker archive (%s)', async phase => {
  const { h, host, request, prepare, label, closeRuntime, writeRemoteLead } = await setupArchive(phase);
  h.settings.disabledControlDeviceIds.push('host');
  await expect(host.archive(request)).rejects.toThrow(
    `[UNSUPPORTED_CAPABILITY] Worker 所在电脑已关闭对${label}（Provider PC）的控制，Worker 已保留。请在 Worker 所在电脑的「设置 → 远程连接」中重新开启控制后重试归档。`,
  );
  expect(h.invoke).not.toHaveBeenCalled();
  expect(closeRuntime).not.toHaveBeenCalled();
  expect(writeRemoteLead).not.toHaveBeenCalled();

  h.settings.disabledControlDeviceIds.length = 0;
  h.revoke();
  await expect(host.archive(request)).rejects.toThrow(`未获准访问${label}（Provider PC）`);
  await h.api.openRemoteLink('host', { explicit: true });
  const fresh = await host.archive(prepare);
  await expect(host.archive(fresh)).resolves.toEqual({ runtimeClosed: true });
  expect(writeRemoteLead).toHaveBeenCalledOnce();
});

it.each([false, true])('stops new automatic work after remote revocation, retaining explicit and reverse access (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  for (let i = 0; i < 3; i++) await expect(h.read()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(h.api.remoteInvoke('host', 'local-db:sessions:list', [])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(h.subscribe('host', ['session:detail'])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(h.api.remoteUnsubscribe('host', ['sessions'])).resolves.toMatchObject({ ok: true });
  expect(h.api.hasOutboundControlIntent('host')).toBe(false);
  expect(h.open).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.online).not.toHaveBeenCalled();
  await expect(h.read('reverse')).resolves.toMatchObject({ ok: true });
  h.settings.disabledControlDeviceIds.push('host');
  await expect(h.api.openRemoteLink('host', { explicit: true })).rejects.toThrow('DEVICE_LINK_CONTROL_DISABLED');
  h.settings.disabledControlDeviceIds.length = 0;
  await h.api.openRemoteLink('host', { explicit: true });
  expect(h.revoked.has('host')).toBe(false);
  await expect(h.read()).resolves.toMatchObject({ ok: true });
});

const detachedCompanion = { ok: false, error: { code: 'LINK_NOT_OPEN', message: COMPANION_LINK_NOT_OPEN_MESSAGE } } as const;
const companionList = [{ version: deviceLink.COMPANION_LIVE_VERSION, kind: 'list' }];

it.each([false, true])('shares one handshake for concurrent detached companion reads and retries each only once (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.deps.client.isLinkReady = () => true;
  const fresh = { ok: true, result: { companions: [] } } as const;
  h.invoke.mockResolvedValueOnce(detachedCompanion).mockResolvedValueOnce(detachedCompanion)
    .mockResolvedValueOnce(fresh).mockResolvedValueOnce(detachedCompanion);
  const read = (args: unknown[]) => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, args);
  const history = [{ ...companionList[0], kind: 'history', companionId: 'bot' }];
  const results = await Promise.all([read(companionList), read(history)]);
  expect(results).toEqual(expect.arrayContaining([fresh, detachedCompanion]));
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.invoke.mock.calls.map(([, payload]) => payload)).toEqual([companionList, history, companionList, history]
    .map(args => ({ channel: deviceLink.COMPANION_LIVE_CHANNEL, args })));
});

it.each(['revoked', 'disabled', 'account', 'replaced', 'closed', 'cancelled'] as const)(
  'does not deliver a late companion read after the target was %s', async transition => {
    const h = setup(false);
    await h.api.openRemoteLink('host');
    h.deps.client.isLinkReady = () => true;
    const cancel = new AbortController();
    const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, companionList, {
      cancelWait: cancel.signal,
    });
    h.invoke.mockResolvedValueOnce(detachedCompanion).mockImplementationOnce(async () => {
      if (transition === 'revoked') h.revoke();
      if (transition === 'disabled') h.settings.disabledControlDeviceIds.push('host');
      if (transition === 'account') h.deps.activeOwnerScopeKey.mockReturnValue('new');
      if (transition === 'replaced') await h.api.openRemoteLink('host');
      if (transition === 'closed') h.deps.openLinkCloseEpochs.set('host', 1);
      if (transition === 'cancelled') cancel.abort();
      return { ok: true, result: 'private' };
    });
    await expect(read()).rejects.toThrow();
    expect(h.invoke).toHaveBeenCalledTimes(2);
  },
);

it('waits before retrying a failed companion handshake and never reopens on an obsolete reply', async () => {
  const h = setup(false);
  await h.api.openRemoteLink('host');
  h.deps.client.isLinkReady = () => true;
  h.open.mockClear();
  const reply = [{ version: deviceLink.COMPANION_LIVE_VERSION, kind: 'reply', companionId: 'bot' }];
  const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, reply);
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    h.invoke.mockResolvedValue(detachedCompanion);
    h.open.mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'offline'));
    await expect(read()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(read()).resolves.toEqual(detachedCompanion);
    expect(h.open).toHaveBeenCalledOnce();
    now.mockReturnValue(3100);
    h.invoke.mockResolvedValueOnce(detachedCompanion).mockResolvedValueOnce({ ok: true, result: 'new' });
    await expect(read()).resolves.toEqual({ ok: true, result: 'new' });
    h.invoke.mockImplementationOnce(async () => {
      h.deps.acceptedHandshakeByPeer.set('host', {});
      return detachedCompanion;
    });
    await expect(read()).resolves.toEqual(detachedCompanion);
    expect(h.open).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it('does not reopen for other refusals, unknown operations, missing handshakes or scoped peers', async () => {
  const h = setup(false);
  h.deps.client.isLinkReady = () => true;
  h.invoke.mockResolvedValue(detachedCompanion);
  const read = (args: unknown[], peer = 'host') => h.api.remoteInvoke(peer, deviceLink.COMPANION_LIVE_CHANNEL, args);
  await expect(read(companionList)).resolves.toEqual(detachedCompanion);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  for (const result of [denied, { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } } as const]) {
    h.invoke.mockResolvedValueOnce(result);
    await expect(read(companionList)).resolves.toEqual(result);
  }
  await expect(read([{ version: 1, kind: 'write' }])).resolves.toEqual(detachedCompanion);
  await expect(read([{ version: 2, kind: 'list' }])).resolves.toEqual(detachedCompanion);
  const scoped = providerShareHostPeer('share', 'host');
  h.deps.acceptedHandshakeByPeer.set(scoped, {});
  await expect(read(companionList, scoped)).resolves.toEqual(detachedCompanion);
  expect(h.open).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledTimes(6);
});

const changedCompanion = (daemon: boolean) => ({
  ok: false,
  error: {
    code: 'ACCESS_REVOKED',
    message: daemon ? '[ACCESS_REVOKED] Companion controller changed' : 'Companion controller changed',
  },
}) as const;

it.each([false, true])('renews the control link once and retries a companion read after Companion controller changed (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.deps.client.isLinkReady = () => true;
  const fresh = { ok: true, result: { companions: [] } } as const;
  h.invoke.mockResolvedValueOnce(changedCompanion(daemon)).mockResolvedValueOnce(fresh);
  const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, companionList);

  await expect(read()).resolves.toEqual(fresh);
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

it.each([false, true])('accepts both bridged and direct Companion controller changed replies regardless of daemon mode (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.deps.client.isLinkReady = () => true;
  const fresh = { ok: true, result: { companions: [] } } as const;
  const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, companionList);
  h.invoke.mockResolvedValueOnce(changedCompanion(true)).mockResolvedValueOnce(fresh);
  await expect(read()).resolves.toEqual(fresh);
  h.invoke.mockResolvedValueOnce(changedCompanion(false)).mockResolvedValueOnce(fresh);
  await expect(read()).resolves.toEqual(fresh);
  expect(h.open).toHaveBeenCalledTimes(2);
});

it.each([false, true])('does not retry companion reads refused for real revocation or disabled remote control (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.deps.client.isLinkReady = () => true;
  const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, companionList);
  const prefix = (code: string, message: string) => daemon ? `[${code}] ${message}` : message;
  const refusals = [
    { ok: false, error: { code: 'ACCESS_REVOKED', message: prefix('ACCESS_REVOKED', 'access revoked by target device') } },
    { ok: false, error: { code: 'REMOTE_DISABLED', message: prefix('REMOTE_DISABLED', 'remote control disabled') } },
  ] as const;
  for (const refusal of refusals) {
    h.invoke.mockResolvedValueOnce(refusal);
    await expect(read()).resolves.toEqual(refusal);
  }
  expect(h.open).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

it.each([false, true])('does not loop or deliver a companion read when renewing the control link is refused (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.deps.client.isLinkReady = () => true;
  h.invoke.mockResolvedValueOnce(changedCompanion(daemon));
  h.open.mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device'));
  const read = () => h.api.remoteBackgroundInvoke('host', deviceLink.COMPANION_LIVE_CHANNEL, companionList);

  await expect(read()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledOnce();
});

it.each([false, true])('does not reopen for a late member recovery reply after revocation (daemon=%s)', async daemon => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host');
  h.open.mockClear();
  h.invoke.mockImplementationOnce(async () => {
    h.revoke();
    return { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } };
  });

  await expect(h.api.remoteInvoke('host', 'maker:worker:update', ['worker']))
    .rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(h.open).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledOnce();
});

it.each([false, true])('only accepts a current sessions grant and cancels retries on denial (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.invoke.mockResolvedValueOnce(denied);
  await expect(h.subscribe()).resolves.toEqual(denied);
  expect(h.revoked.has('host')).toBe(true);
  expect(h.deps.transportTimeoutReopen.cancel).toHaveBeenCalledWith('host');
  h.open.mockClear();
  await expect(h.read()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  h.invoke.mockImplementationOnce(async () => { h.revoke(); return { ok: true, result: null }; });
  await expect(h.subscribe()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(h.revoked.has('host')).toBe(true);
  expect(h.open).not.toHaveBeenCalled();
  await expect(h.subscribe()).resolves.toMatchObject({ ok: true });
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.revoked.has('host')).toBe(false);
  expect(h.deps.replayActiveSubscriptions).toHaveBeenCalledWith(daemon ? 'daemon-link-accepted:host' : 'access-restored', 'host');
  await expect(h.read()).resolves.toMatchObject({ ok: true });
});

const missingRoute = { ok: false, error: {
  code: 'NOT_CONNECTED', message: '[NOT_CONNECTED] no current Device Link subscription route',
} } as const;

it.each([false, true])('restores a daemon subscription only after an accepted handshake (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  h.invoke.mockResolvedValueOnce(missingRoute);
  h.open.mockImplementationOnce(async () => {
    expect(h.revoked.has('host')).toBe(true);
    return { appVersion: '1', allowlistHash: 'test' };
  });
  await expect(h.subscribe()).resolves.toMatchObject({ ok: true });
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.revoked.has('host')).toBe(false);
  const refused = setup(daemon);
  refused.revoke();
  refused.invoke.mockResolvedValueOnce(missingRoute);
  refused.open.mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'revoked'));
  await expect(refused.subscribe()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(refused.invoke).toHaveBeenCalledOnce();
  expect(refused.revoked.has('host')).toBe(true);
});

it.each([false, true])('rejects a malformed reply after restoring a daemon route (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  h.invoke.mockResolvedValueOnce(missingRoute).mockResolvedValueOnce({ ok: true, result: { ok: false } });
  await expect(h.subscribe()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.revoked.has('host')).toBe(false);
});

it.each([false, true])('does not restore access on malformed or unrelated replies (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  for (const result of [[], { ok: false }, 'unexpected', undefined]) {
    h.invoke.mockResolvedValueOnce({ ok: true, result });
    await expect(h.subscribe()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  }
  const offline = { ok: false, error: { code: 'NOT_CONNECTED', message: 'offline' } } as const;
  h.invoke.mockResolvedValueOnce(offline);
  await expect(h.subscribe()).resolves.toEqual(offline);
  expect(h.open).not.toHaveBeenCalled();
  expect(h.revoked.has('host')).toBe(true);
});

it.each([false, true])('accepts concurrent successful sessions probes without losing a registration (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  const delayed = Promise.withResolvers<InvokeResultPayload>();
  const sent = Promise.withResolvers<void>();
  h.invoke.mockImplementationOnce(() => { sent.resolve(); return delayed.promise; });
  const first = h.subscribe();
  await sent.promise;
  await expect(h.subscribe()).resolves.toMatchObject({ ok: true });
  delayed.resolve({ ok: true, result: { ok: true } });
  await expect(first).resolves.toMatchObject({ ok: true });
  expect(h.open).toHaveBeenCalledOnce();
});

it.each([false, true])('does not join or close a newer handshake after revocation (daemon=%s)', async daemon => {
  const h = setup(daemon);
  const delayed = Promise.withResolvers<{ appVersion: string; allowlistHash: string }>();
  const sent = Promise.withResolvers<void>();
  h.open.mockImplementationOnce(() => { sent.resolve(); return delayed.promise; });
  const previous = h.api.openRemoteLink('host').catch((e: DeviceLinkError) => e.code);
  await sent.promise;
  h.revoke();
  const next = h.api.openRemoteLink('host', { explicit: true }).catch((e: DeviceLinkError) => e.code);
  await Promise.resolve();
  delayed.resolve({ appVersion: '1', allowlistHash: 'old' });
  await expect(previous).resolves.toBe('LINK_NOT_OPEN');
  await expect(next).resolves.toMatchObject({ allowlistHash: 'test' });
  expect(h.deps.closeOutboundLinkViaRemoteDaemon).not.toHaveBeenCalled();
  expect(h.revoked.has('host')).toBe(false);
});

it('ignores an old daemon route after reconnect during a probe', async () => {
  const h = setup(true);
  h.revoke();
  h.invoke.mockImplementationOnce(async () => {
    h.deps.getActiveRemoteDaemonBridge().currentConnectionEpoch++;
    return missingRoute;
  });
  await expect(h.subscribe()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  expect(h.open).not.toHaveBeenCalled();
  expect(h.revoked.has('host')).toBe(true);
});

it.each([false, true])('only applies listing denials from the current handshake (daemon=%s)', async daemon => {
  for (const path of ['ordinary', 'retry', 'other peer', 'failed open', 'current retry']) {
    const h = setup(daemon);
    const retry = path === 'retry' || path === 'current retry';
    if (retry) {
      h.revoke();
      h.invoke.mockResolvedValueOnce(missingRoute);
    }
    h.invoke.mockImplementationOnce(async () => {
      if (path === 'failed open') {
        h.open.mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'offline'));
        await expect(h.api.openRemoteLink('host', { explicit: true })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      } else if (path !== 'current retry') {
        await h.api.openRemoteLink(path === 'other peer' ? 'other' : 'host', { explicit: true });
      }
      return denied;
    });
    if (path === 'ordinary' || path === 'retry') {
      await expect(h.subscribe()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(h.revoked.has('host')).toBe(false);
      await expect(h.read()).resolves.toMatchObject({ ok: true });
    } else {
      await expect(h.subscribe()).resolves.toEqual(denied);
      expect(h.revoked.has('host')).toBe(true);
    }
  }
});

it.each([false, true])('ignores a delayed probe denial after a newer grant (daemon=%s)', async daemon => {
  for (const grant of ['explicit', 'probe']) {
    const h = setup(daemon);
    h.revoke();
    h.invoke.mockImplementationOnce(async () => {
      if (grant === 'explicit') await h.api.openRemoteLink('host', { explicit: true });
      else await h.subscribe();
      return denied;
    });
    await expect(h.subscribe()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(h.revoked.has('host')).toBe(false);
    await expect(h.read()).resolves.toMatchObject({ ok: true });
  }
});

it.each([false, true])('keeps an in-flight explicit reconnect alive when a probe denial arrives first (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  h.deps.broadcast.mockClear();
  const probeSent = Promise.withResolvers<void>();
  const probeReply = Promise.withResolvers<InvokeResultPayload>();
  const openSent = Promise.withResolvers<void>();
  const openReply = Promise.withResolvers<{ appVersion: string; allowlistHash: string }>();
  h.invoke.mockImplementationOnce(() => { probeSent.resolve(); return probeReply.promise; });
  h.open.mockImplementationOnce(() => { openSent.resolve(); return openReply.promise; });

  const probing = h.subscribe();
  await probeSent.promise;
  const reopening = h.api.openRemoteLink('host', { explicit: true });
  await openSent.promise;

  probeReply.resolve(denied);
  await expect(probing).resolves.toEqual(denied);

  openReply.resolve({ appVersion: '1', allowlistHash: 'test' });
  await expect(reopening).resolves.toMatchObject({ allowlistHash: 'test' });
  expect(h.deps.broadcast).not.toHaveBeenCalledWith(h.deps.DEVICE_LINK_PUSH.ACCESS_REVOKED, { deviceId: 'host' });
  expect(h.deps.broadcast).toHaveBeenCalledWith(h.deps.DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'host' });
  expect(h.revoked.has('host')).toBe(false);
  await expect(h.read()).resolves.toMatchObject({ ok: true });
});

it.each([false, true])('rejects stale grants and queued writes after revocation (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.open.mockImplementationOnce(async () => { h.revoke(); return { appVersion: '1', allowlistHash: 'test' }; });
  await expect(h.api.openRemoteLink('host', { explicit: true })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(h.revoked.has('host')).toBe(true);
  await h.api.openRemoteLink('host', { explicit: true });
  h.invoke.mockImplementationOnce(async (_peer, _payload, _timeout, options) => {
    h.revoke();
    options?.preSend?.();
    return { ok: true, result: null };
  });
  await expect(h.api.remoteInvoke('host', 'local-db:sessions:list', [])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(h.invoke).toHaveBeenCalledOnce();
});

it('retains the bridge capability boundary for older daemons', async () => {
  const legacy = setup(true, false);
  await legacy.read();
  expect(legacy.open.mock.calls[0]?.[3]?.preSend).toBeUndefined();
  expect(legacy.invoke.mock.calls[0]?.[3]?.preSend).toBeUndefined();
  legacy.revoke();
  await expect(legacy.read()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  expect(legacy.open).toHaveBeenCalledOnce();
});

it('does not turn unrelated denials into device revocations', async () => {
  const h = setup(false);
  h.invoke.mockResolvedValue(denied);
  await h.subscribe(providerShareHostPeer('share', 'host'));
  await h.api.remoteInvoke('host', 'maker:remote-agent:v1', []);
  expect(h.revoked.size).toBe(0);
});

it.each([false, true])('broadcasts peer-link-reopened only when openRemoteLink clears remote revocation (daemon=%s)', async (daemon) => {
  const h = setup(daemon);
  await h.api.openRemoteLink('host', { explicit: true });
  expect(h.deps.broadcast).not.toHaveBeenCalledWith(h.deps.DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'host' });

  h.revoke();
  expect(h.revoked.has('host')).toBe(true);
  h.deps.broadcast.mockClear();

  await h.api.openRemoteLink('host', { explicit: true });
  expect(h.revoked.has('host')).toBe(false);
  expect(h.deps.broadcast).toHaveBeenCalledWith(h.deps.DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'host' });
});

function compileRestoredHook() {
  let hook: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'onPeerRemoteAccessRestored') hook = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!hook) throw new Error('onPeerRemoteAccessRestored hook not found');
  const output = ts.transpileModule(`const hook = ${hook.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return (deps: Record<string, unknown>) =>
    new Function(...Object.keys(deps), `${output};return hook;`)(...Object.values(deps)) as (deviceId: string) => void;
}

it('notifies the renderer and replays subscriptions when a plugin handshake restores remote access', () => {
  const build = compileRestoredHook();
  const revokedByRemote = new Set(['host']);
  const broadcast = vi.fn();
  const replayActiveSubscriptions = vi.fn();
  const hook = build({
    revokedByRemote, peerAccessRevision: 0, broadcast, replayActiveSubscriptions,
    DEVICE_LINK_PUSH: { PEER_LINK_REOPENED: 'device-link:peer-link-reopened' },
  });

  hook('other');
  expect(broadcast).not.toHaveBeenCalled();
  expect(replayActiveSubscriptions).not.toHaveBeenCalled();

  hook('host');
  expect(revokedByRemote.has('host')).toBe(false);
  expect(broadcast).toHaveBeenCalledOnce();
  expect(broadcast).toHaveBeenCalledWith('device-link:peer-link-reopened', { deviceId: 'host' });
  expect(replayActiveSubscriptions).toHaveBeenCalledWith('access-restored', 'host');

  hook('host');
  expect(broadcast).toHaveBeenCalledOnce();
});
