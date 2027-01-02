import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isScopedPeer,
  parseProviderSharePeer,
  providerShareHostPeer,
  type Envelope,
  type ProviderShareReceived,
} from '@cindy/device-link';
import { parseModelCatalogKey } from '../../../shared/controlledModelCatalog.js';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';
import {
  logicalPoolShare,
  receivedHostPeer,
  replacePoolTargets,
  type PoolTarget,
} from '../agentNetPoolTarget.js';

const source = ts.createSourceFile(
  'index.ts',
  readFileSync(new URL('../index.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

let inboundDecl: ts.VariableDeclaration | undefined;
function findInbound(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'handleInboundControlFrame') {
    inboundDecl = node;
  }
  ts.forEachChild(node, findInbound);
}
findInbound(source);

const deniedStmt = source.statements.find(
  (node): node is ts.ExpressionStatement =>
    ts.isExpressionStatement(node)
    && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(source) === 'onProviderMetadataDenied',
);

if (!inboundDecl || !deniedStmt) {
  throw new Error('Failed to locate handleInboundControlFrame or onProviderMetadataDenied in index.ts');
}

const compiled = ts.transpileModule(
  [
    `const ${inboundDecl.getText(source)};`,
    deniedStmt.getText(source),
  ].join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function makeReceivedShare(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: 'share-1',
    memberId: 'member-1',
    providerId: 'openai',
    providerLabel: 'OpenAI',
    hostDeviceId: 'owner-host-1',
    deviceName: 'Owner Mac',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    ...overrides,
  };
}

function makePoolTarget(overrides: Partial<PoolTarget> = {}): PoolTarget {
  return {
    pin: { certificate: {} as PoolTarget['pin']['certificate'], signature: 'test-sig' },
    resourceId: 'pool-11111111-1111-4111-8111-111111111111',
    networkId: 'account:pool',
    rootPublicKey: 'A'.repeat(43),
    hostDeviceId: 'pool-host-1',
    memberId: 'member-1',
    providerId: 'openai',
    hostDeviceOnline: true,
    ...overrides,
  };
}

function createHarness(shares: () => ProviderShareReceived[]) {
  const broadcast = vi.fn();
  const notifyReceivedShareCatalogChanged = vi.fn();
  const tapRemoteModelCatalogChange = vi.fn();
  const notifyRemotePushChannel = vi.fn();
  const handleProviderMetadataSourcePush = vi.fn();
  let deniedListener: ((target: string) => void) | null = null;

  const deps = {
    parseProviderSharePeer,
    isScopedPeer,
    parseModelCatalogKey,
    logicalPoolShare,
    receivedHostPeer,
    DEVICE_LINK_PUSH,
    MAKER_PUSH: { EVENT: 'maker:event' },
    MAKER_EVENT_BATCH_CHANNEL: 'maker:event:batch',
    REMOTE_CONTROL_CONSENT_CHANNEL: 'remote-control:consent',
    SSH_ACCESS_ANNOUNCE_CHANNEL: 'ssh-access:announce',
    DL_VOICE_CALL_EVENT_CHANNEL: 'voice-call:event',
    DL_VOICE_DICTIONARY_SYNC_CHANNEL: 'voice-dictionary:sync',
    PLUGIN_SYNC_CHANNEL: 'plugin:sync',
    REMOTE_PLUGIN_CATALOG_CHANNEL: 'remote-plugin:catalog',
    REMOTE_PLUGIN_RECEIPT_CHANNEL: 'remote-plugin:receipt',
    RETIRED_CONTACTS_SYNC_CHANNEL: 'contacts:retired-sync',
    getReceivedShares: shares,
    broadcast,
    notifyReceivedShareCatalogChanged,
    tapRemoteModelCatalogChange,
    notifyRemotePushChannel,
    handleProviderMetadataSourcePush,
    onProviderMetadataDenied: (listener: (target: string) => void) => {
      deniedListener = listener;
      return () => {
        if (deniedListener === listener) deniedListener = null;
      };
    },
    isDeviceRevoked: () => false,
    sharedHostStreams: new Map<string, { streamId: string; epoch: number }>(),
    routeLinkCloseForReopen: vi.fn(),
    transportTimeoutReopen: { cancel: vi.fn() },
    primaryPeerRestartObserver: { onLinkClose: vi.fn() },
    noteRemoteAccessRevoked: vi.fn(),
    getRemoteLinkCloseEpoch: () => 0,
    openLinkCloseEpochs: new Map<string, number>(),
    invalidateProviderMetadataContinuity: vi.fn(),
    notifyRemoteLinkClosed: vi.fn(),
    refreshRemoteStatus: vi.fn(),
    remoteControlConsent: { receive: vi.fn() },
    sshAccessController: null,
    notifyRemoteVoiceCallEvent: vi.fn(),
    shouldExchangeDictionaryWith: () => false,
    getControllerPlatform: () => undefined,
    getControllerApp: () => undefined,
    handleIncomingDictionaryState: vi.fn(),
    pluginSyncAccess: { receive: () => false },
    pluginDeviceSync: { receive: vi.fn() },
    remotePluginCallService: { handleCatalogPush: vi.fn(), handleReceiptPush: vi.fn() },
    expandMakerEventBatchPayload: () => [],
  };

  const { handleInboundControlFrame } = new Function(
    ...Object.keys(deps),
    `${compiled}\nreturn { handleInboundControlFrame };`,
  )(...Object.values(deps)) as {
    handleInboundControlFrame: (env: Envelope) => void;
  };

  return {
    handleInboundControlFrame,
    emitMetadataDenied: (target: string) => {
      if (!deniedListener) throw new Error('onProviderMetadataDenied listener was not registered');
      deniedListener(target);
    },
    broadcast,
    notifyReceivedShareCatalogChanged,
    tapRemoteModelCatalogChange,
  };
}

afterEach(() => {
  replacePoolTargets(new Map());
});

describe('pool provider share catalog push and denial broadcast', () => {
  it('maps pool resourceId to logical shareId when broadcasting maker:provider:changed', () => {
    const poolTarget = makePoolTarget();
    replacePoolTargets(new Map([['share-1', poolTarget]]));
    const share = makeReceivedShare({
      shareId: 'share-1',
      memberId: poolTarget.memberId,
      providerId: poolTarget.providerId,
      hostDeviceId: poolTarget.hostDeviceId,
      status: 'active',
    });
    const poolPeer = receivedHostPeer(share);
    expect(poolPeer).toBe(providerShareHostPeer(poolTarget.resourceId, poolTarget.hostDeviceId));

    const h = createHarness(() => [share]);
    h.handleInboundControlFrame({
      v: 1,
      kind: 'push',
      src: poolPeer,
      payload: { channel: 'maker:provider:changed', payload: {} },
    });

    expect(h.notifyReceivedShareCatalogChanged).toHaveBeenCalledExactlyOnceWith('share:share-1');
    expect(h.broadcast).toHaveBeenCalledExactlyOnceWith(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'share:share-1',
      channel: 'maker:provider:changed',
      payload: {},
    });
  });

  it('keeps ordinary share deviceId unchanged and skips broadcast for inactive or removed shares', () => {
    const ordinaryShare = makeReceivedShare({
      shareId: 'share-normal',
      hostDeviceId: 'owner-host-1',
      status: 'active',
    });
    const poolTarget = makePoolTarget({
      resourceId: 'pool-22222222-2222-4222-8222-222222222222',
      hostDeviceId: 'pool-host-2',
    });
    replacePoolTargets(new Map([['share-paused', poolTarget]]));
    const pausedPoolShare = makeReceivedShare({
      shareId: 'share-paused',
      memberId: poolTarget.memberId,
      providerId: poolTarget.providerId,
      hostDeviceId: poolTarget.hostDeviceId,
      status: 'paused',
    });

    const h = createHarness(() => [ordinaryShare, pausedPoolShare]);
    h.handleInboundControlFrame({
      v: 1,
      kind: 'push',
      src: receivedHostPeer(ordinaryShare),
      payload: { channel: 'maker:provider:changed', payload: {} },
    });

    expect(h.notifyReceivedShareCatalogChanged).toHaveBeenCalledExactlyOnceWith('share:share-normal');
    expect(h.broadcast).toHaveBeenCalledExactlyOnceWith(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'share:share-normal',
      channel: 'maker:provider:changed',
      payload: {},
    });

    h.notifyReceivedShareCatalogChanged.mockClear();
    h.broadcast.mockClear();

    h.handleInboundControlFrame({
      v: 1,
      kind: 'push',
      src: providerShareHostPeer(poolTarget.resourceId, poolTarget.hostDeviceId),
      payload: { channel: 'maker:provider:changed', payload: {} },
    });
    h.handleInboundControlFrame({
      v: 1,
      kind: 'push',
      src: providerShareHostPeer('share-removed', 'owner-host-9'),
      payload: { channel: 'maker:provider:changed', payload: {} },
    });

    expect(h.notifyReceivedShareCatalogChanged).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it('maps pool resourceId to logical shareId when broadcasting onProviderMetadataDenied', () => {
    const poolTarget = makePoolTarget({
      resourceId: 'pool-33333333-3333-4333-8333-333333333333',
      hostDeviceId: 'pool-host-3',
    });
    replacePoolTargets(new Map([['share-1', poolTarget]]));
    const h = createHarness(() => []);

    const poolPeer = providerShareHostPeer(poolTarget.resourceId, poolTarget.hostDeviceId);
    h.emitMetadataDenied(poolPeer);
    expect(h.broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'share:share-1',
      channel: 'maker:provider:changed',
      payload: { providerContinuity: { stale: true, remainingMs: 0 } },
    });

    const normalPeer = providerShareHostPeer('share-normal', 'owner-host-1');
    h.emitMetadataDenied(normalPeer);
    expect(h.broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'share:share-normal',
      channel: 'maker:provider:changed',
      payload: { providerContinuity: { stale: true, remainingMs: 0 } },
    });

    h.emitMetadataDenied('peer-device-1');
    expect(h.broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: 'peer-device-1',
      channel: 'maker:provider:changed',
      payload: { providerContinuity: { stale: true, remainingMs: 0 } },
    });
    expect(h.tapRemoteModelCatalogChange).toHaveBeenLastCalledWith('peer-device-1', 'maker:provider:changed', false);
  });
});
