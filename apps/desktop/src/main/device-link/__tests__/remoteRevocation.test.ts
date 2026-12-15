import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  DeviceLinkError, DL_SUBSCRIBE_CHANNEL, isBestEffortTeardownInvoke, isScopedPeer,
  isSshTunnelOpenInvoke, isProviderSharePeer, parseProviderSharePeer, providerShareHostPeer, type InvokeResultPayload,
} from '@cindy/device-link';
import { routeLinkCloseForReopen } from '../transportTimeoutReopen';
import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery, requiresSessionLink } from '../linkRecovery';

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const entries = new Set([
  'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke', 'backgroundInvokeDevice', 'backgroundInvokeDeviceLive',
  'openRemoteLink', 'remoteSubscribe', 'assertRemoteControlTargetEnabled', 'assertRemoteControlTargetEnabledAfterReopen',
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
  const deps = {
    routeLinkCloseForReopen, primaryPeerRestartObserver: { onLinkClose() {} }, handleProviderMetadataSourcePush() {},
    DeviceLinkError, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
    requiresSessionLink, isScopedPeer, parseProviderSharePeer, isProviderSharePeer, DL_SUBSCRIBE_CHANNEL,
    readDeviceLinkSettings: () => settings, activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
    openLinkCloseEpochs: epochs, revokedByRemote: revoked, openLinkInFlight: new Map(), peerAccessRevision: 0,
    daemonOutboundLinks: new Set(), isDelegatedToLiveDaemon: () => daemon,
    getActiveRemoteDaemonBridge: () => ({ supportsOutboundPreSendCheck }),
    openOutboundLinkViaRemoteDaemon: open, invokeOutboundViaRemoteDaemon: invoke, closeOutboundLinkViaRemoteDaemon: vi.fn(),
    client: { openLink: open, invoke, isLinkReady: () => false, needsLinkRecovery: () => false, isOutboundExplicitlyClosed: () => false },
    ensureOnlineForRequest: online, assertNotStandby() {}, assertBackgroundLinkAccepted() {}, responsivenessTracker: null,
    invokeProviderMetadataContinuity: (_id: string, _channel: string, _args: unknown[], run: () => unknown) => run(),
    resolveRemoteAgentTargetWhenReady: async (id: string) => id, tryPeerInvoke: async () => null,
    isShareAvailabilityRead: () => false, resolveRemoteInvokeTimeoutMs: () => undefined,
    snapshotSubscriptions: (deviceId: string) => [{ deviceId, topics: ['sessions', 'session:detail'] }],
    sharedTaskTopics: (_id: string, topics: string[]) => topics, replayActiveSubscriptions: vi.fn(), shortDeviceRef: String,
    deviceName: () => 'test', app: { getVersion: () => '1' }, linkOpenCapabilities: () => [], CONTROLLER_CAPABILITIES: [],
    invalidateProviderMetadataContinuity() {}, remoteControlConsent: { peerRevoked() {} }, linkedShareUpgrade: null,
    sshAccessController: null, pluginSyncAccess: { invalidate() {} }, notifyRemotePushChannel() {}, broadcast() {},
    DEVICE_LINK_PUSH: {}, notifyRemoteLinkClosed() {}, transportTimeoutReopen: { cancel: vi.fn() }, cancelSubscriptionReplay() {},
  };
  const api = new Function(...Object.keys(deps), compiled + ';return { remoteBackgroundInvoke, remoteInvoke, remoteSubscribe, openRemoteLink, hasOutboundControlIntent, handleInboundControlFrame };')(...Object.values(deps));
  const read = (id = 'host') => api.remoteBackgroundInvoke(id, 'local-db:sessions:list', []);
  const subscribe = (id = 'host', topics = ['sessions']) => api.remoteSubscribe(id, topics);
  const revoke = () => api.handleInboundControlFrame({ kind: 'link-close', src: 'host', payload: { reason: 'revoked' } });
  return { api, read, subscribe, revoke, revoked, open, invoke, online, settings, deps };
}

const denied = { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } } as const;

it.each([false, true])('stops new automatic work after remote revocation, retaining explicit and reverse access (daemon=%s)', async daemon => {
  const h = setup(daemon);
  h.revoke();
  for (let i = 0; i < 3; i++) await expect(h.read()).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(h.api.remoteInvoke('host', 'local-db:sessions:list', [])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(h.subscribe('host', ['session:detail'])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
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
  await expect(h.subscribe()).resolves.toMatchObject({ ok: true });
  expect(h.open).not.toHaveBeenCalled();
  expect(h.revoked.has('host')).toBe(false);
  expect(h.deps.replayActiveSubscriptions).toHaveBeenCalledWith('access-restored', 'host');
  await expect(h.read()).resolves.toMatchObject({ ok: true });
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
