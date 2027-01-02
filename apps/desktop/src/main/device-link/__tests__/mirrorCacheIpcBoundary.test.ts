import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  trusted: true,
  ownerGeneration: 1,
  invalidations: new Set<() => void>(),
  ownerScope: 'cloud:owner-x:1',
  senderDestroyed: false,
  selectFile: vi.fn(),
  peerUpload: undefined as undefined | ((source: Buffer, mime?: string, signal?: AbortSignal) => Promise<string | null>),
  canUseDeviceLink: true,
  diagnosticsInfo: vi.fn(),
  dialEvidence: vi.fn(),
  loggers: {} as Record<string, { warn: ReturnType<typeof vi.fn> }>,
  quitHandlers: new Map<string, { fn: () => void; phase: string }>(),
  cache: {
    readMessages: vi.fn(async () => [] as Record<string, unknown>[]),
    readMessagesWithInvalidation: vi.fn(async () => ({
      messages: [] as Record<string, unknown>[],
      invalidation: 0,
    })),
    writeMessages: vi.fn(async () => ({ invalidation: 0 })),
    readSessionList: vi.fn(async () => [] as unknown[]),
    readSessionListWithInvalidation: vi.fn(async () => ({
      devices: [] as unknown[],
      ownerRoot: '/data/owners/x/device-link-mirror-cache',
      accountCounter: 0,
    })),
    writeSessionList: vi.fn(async () => undefined),
    clearDevice: vi.fn(async () => undefined),
    clearAll: vi.fn(async () => undefined),
  },
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  dialog: { showOpenDialog: h.selectFile },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
}));
vi.mock('../../logger', () => ({
  createLogger: (scope: string) => {
    const logger = {
      warn: vi.fn(),
      error: vi.fn(),
      info: scope === 'device-link:ipc-diagnostics' ? h.diagnosticsInfo : vi.fn(),
      debug: vi.fn(),
    };
    h.loggers[scope] = logger;
    return logger;
  },
}));
vi.mock('../agentNetRuntime.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agentNetRuntime.js')>(), agentNetDialEvidence: h.dialEvidence,
}));
vi.mock('../../lifecycle', () => ({
  onQuit: (name: string, fn: () => void, phase: string) => {
    h.quitHandlers.set(name, { fn, phase });
  },
}));
vi.mock('../../appSessionState', () => ({
  onAppSessionInvalidated: (cancel: () => void) => { h.invalidations.add(cancel); return () => h.invalidations.delete(cancel); },
  getActiveAppSession: () => ({ dataOwnerId: 'owner-x', generation: h.ownerGeneration, mode: 'cloud' }),
  isAppSessionBoundaryPending: () => false,
  activeOwnerScopeKey: (): string => h.ownerScope,
  ownerScopedUserDataPath: (...parts: string[]): string => ['/data/owners/x', ...parts].join('/'),
}));
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../mirrorCachePurgeQueue', () => ({
  enqueuePurge: vi.fn(async () => undefined),
  hasPendingPurgeRecords: async (): Promise<boolean> => false,
}));
vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: () => {
    if (!h.trusted) throw new Error('[PERMISSION_DENIED] 此操作只能从 Cindy 主页面发起');
  },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseDeviceLink: h.canUseDeviceLink }),
}));
vi.mock('../../appCapabilities', () => ({
  getAppCapabilities: () => ({ canUseDeviceLink: h.canUseDeviceLink }),
}));
vi.mock('../mirrorCacheStore', () => ({
  getMirrorCache: () => h.cache,
}));
vi.mock('../../serverApiClient.desktop', () => ({
  serverApiFetch: vi.fn(),
  ServerApiError: class ServerApiError extends Error {},
}));
vi.mock('../../authManager.js', () => ({
  getAccessToken: vi.fn(),
  getCurrentUserId: vi.fn(),
  getDeviceId: vi.fn(),
  getActiveAuthRealm: vi.fn(),
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: vi.fn(),
}));
vi.mock('../index', () => ({
  onRemoteLinkClosed: () => () => undefined,
  getDeviceLinkStatus: () => 'online',
  getDeviceLinkPeerLinks: () => ({ links: [{ deviceId: 'dev-1', path: 'relay', rttMs: 12, open: true, sentAgoMs: null, receivedAgoMs: null }], relayRttMs: 40 }),
  hasOfflineDirectPath: () => false,
  isDeviceDataPathAvailable: () => false,
  isPeerControlAvailable: () => true,
  getPeerControlState: () => ({ online: true, available: true, disabled: false }),
  captureRemoteControlTargetAccess: () => () => {},
  isPresenceFreshAfterRequest: () => false,
  forgetPeerControlState: () => {},
  getDirectDataDeviceIds: () => [],
  getDeviceLinkConnectionIssue: () => null,
  isDeviceLinkStandby: () => false,
  getDeviceIdentityConflict: () => null,
  getUnresponsiveDeviceIds: () => [],
  getUntrustedTransportDeviceIds: () => [],
  getRevokedByRemoteDeviceIds: () => [],
  clearDeviceResponsiveness: vi.fn(),
  setRemoteControlEnabled: vi.fn(),
  setRemoteTerminalEnabled: vi.fn(),
  setKeepAwakeEnabled: vi.fn(),
  rejoinThisDevice: vi.fn(),
  openRemoteLink: vi.fn(),
  closeRemoteLink: vi.fn(),
  getRemoteLinkCloseEpoch: () => 0,
  remoteInvoke: vi.fn(),
  providerShareHostInvoke: vi.fn(),
  remoteSubscribe: vi.fn(),
  remoteUnsubscribe: vi.fn(),
  disconnectAllControllers: vi.fn(),
  disconnectOneController: vi.fn(),
  revokeController: vi.fn(),
  restoreController: vi.fn(),
  broadcast: vi.fn(),
  deviceLinkApiBase: 'https://example.invalid',
  applyControllerDisplayNameListSnapshot: vi.fn(),
  applyControllerPresenceListSnapshot: vi.fn(),
  beginControllerDisplayNameDirectoryRefresh: vi.fn(() => 1),
  captureControllerDisplayNameRequestEpoch: () => 0,
  captureControllerPresenceRequestEpoch: () => 0,
  isLatestControllerDisplayNameDirectoryRefresh: vi.fn(() => true),
  waitForNewerControllerDisplayNameDirectoryRefresh: vi.fn(async () => {}),
  readControllerDisplayNameFreshnessSince: () => ({
    changedAfterRequest: false,
    authoritativeName: null,
  }),
  getSelfDeviceId: () => 'self-device',
}));
vi.mock('../dispatch.desktop', () => ({ getActiveControllers: () => [] }));
vi.mock('../filePeer', () => ({ tryUploadPeerAttachment: vi.fn(async () => null), releaseUploadedPeerAttachment: vi.fn(async () => undefined) }));
vi.mock('../outboundMedia', () => ({
  rewriteOutboundMedia: vi.fn(async (_c, a) => a),
  withPeerAttachmentUpload: (upload: typeof h.peerUpload, operation: () => unknown) => { h.peerUpload = upload; return operation(); },
}));
vi.mock('../outboundSessionReferences', () => ({
  outboundSessionReferencesRequested: () => false,
  rewriteOutboundSessionReferences: vi.fn(async (_c, a) => a),
}));
vi.mock('../settings-store.desktop', () => ({
  forgetLastKnownDeviceName: vi.fn(),
  isPlaceholderDeviceName: () => false,
  normalizeCachedDeviceName: (name: string) => name.trim() || null,
  readDeviceLinkSettings: () => ({
    remoteControlEnabled: true,
    keepAwake: false,
    revokedControllers: [],
    disabledControlDeviceIds: [],
    lastKnownDeviceNames: {},
  }),
  readLastKnownDeviceNames: () => ({}),
  rememberLastKnownDeviceName: vi.fn(),
  setDeviceControlEnabled: vi.fn(),
}));
vi.mock('../subscriptionRefcount', () => ({
  recordSubscribe: vi.fn(),
  recordUnsubscribe: vi.fn(() => []),
  recordWindowGone: vi.fn(() => []),
  snapshotSubscriptions: vi.fn(() => []),
  resetDevice: vi.fn(),
  resetAll: vi.fn(),
}));

import { DEVICE_LINK_INVOKE } from '../../../shared/deviceLinkIpc';
import { registerDeviceLinkIpc } from '../ipc';
import { setRemoteCompletionDismisser } from '../remoteReadConfirmation.js';
import { setStructuredDiagnosticRecorder } from '../../log-upload/diagnosticSink';
import { readWithSourceFileAccessRecovery, sourceFileAccessTransferOptions, onSourceFileAccessDiscard } from '../sourceFileAccessRecovery';
import { rewriteOutboundMedia } from '../outboundMedia';
import { releaseUploadedPeerAttachment, tryUploadPeerAttachment } from '../filePeer';
import { COMPOSER_DRAFT_MUTATE_CHANNEL, DeviceLinkError, REMOTE_INVOKE_ALLOWLIST } from '@cindy/device-link';
import { DESKTOP_LOCAL } from '../../../shared/remoteDesktop';
import { LOCAL_NETWORK_LOCAL } from '../../../shared/localNetwork';
import {
  setRemoteControlEnabled,
  revokeController,
  restoreController,
  disconnectAllControllers,
  disconnectOneController,
  remoteInvoke,
} from '../index';
import { setDeviceControlEnabled } from '../settings-store.desktop';
import { REMOTE_WEB_PAGE_OPEN } from '../../../shared/remoteWebPage';

const senderEvents = new EventEmitter();
const destroyedAccess = (): never => { throw new Error('Object has been destroyed'); };
const FRAME = {
  get detached(): boolean { return h.senderDestroyed ? destroyedAccess() : false; },
};
const senderFocused = vi.fn(() => true);
const sender = Object.assign(senderEvents, { id: 42, isDestroyed: () => h.senderDestroyed, isFocused: senderFocused, mainFrame: FRAME });
Object.defineProperty(sender, 'mainFrame', {
  get: () => (h.senderDestroyed ? destroyedAccess() : FRAME),
});
const EVENT = {
  sender,
  senderFrame: FRAME,
} as unknown as Electron.IpcMainInvokeEvent;

const MIRROR_CACHE_CALLS: Array<[string, unknown]> = [
  [DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_MESSAGES, { deviceId: 'dev-1', sessionId: 'sess-1' }],
  [
    DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_MESSAGES,
    { deviceId: 'dev-1', sessionId: 'sess-1', messages: [] },
  ],
  [DEVICE_LINK_INVOKE.MIRROR_CACHE_GET_SESSION_LIST, undefined],
  [DEVICE_LINK_INVOKE.MIRROR_CACHE_PUT_SESSION_LIST, { devices: [] }],
  [DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, { deviceId: 'dev-1' }],
];

async function call(channel: string, payload: unknown): Promise<unknown> {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler(EVENT, payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(remoteInvoke).mockReset();
  vi.mocked(rewriteOutboundMedia).mockReset().mockImplementation(async (_channel, args) => args);
  h.selectFile.mockReset();
  senderEvents.removeAllListeners();
  h.invalidations.clear();
  h.handlers.clear();
  h.quitHandlers.clear();
  h.trusted = true;
  h.ownerGeneration = 1;
  h.ownerScope = 'cloud:owner-x:1';
  h.senderDestroyed = false;
  h.canUseDeviceLink = true;
  registerDeviceLinkIpc();
});

describe('remote read receipt IPC', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const dismiss = vi.fn();
  const args = ['session', 'passive', 'batch-1', { reportCleared: true }];
  const read = () => call(DEVICE_LINK_INVOKE.INVOKE, { deviceId: 'dev-1', channel: 'notification:clear-session-attention', args });
  const sentArgs = () => vi.mocked(remoteInvoke).mock.calls.map((sent) => sent[2]);

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    senderFocused.mockReset().mockReturnValue(true);
    dismiss.mockReset();
    setRemoteCompletionDismisser(dismiss);
  });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); });

  it('withdraws only when the foreground window gets the executor confirmation back', async () => {
    vi.mocked(remoteInvoke).mockResolvedValue({ ok: true, result: { cleared: true } });
    await expect(read()).resolves.toEqual({ cleared: true });
    expect(sentArgs()).toEqual([args]);
    expect(dismiss).toHaveBeenCalledExactlyOnceWith('session', 'dev-1', 'batch-1', { ownerScopeKey: 'cloud:owner-x:1', ownerStamp: undefined });

    for (const result of [{ cleared: false }, undefined, null]) {
      vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result });
      await read();
    }
    vi.mocked(remoteInvoke).mockImplementationOnce(async () => {
      senderFocused.mockReturnValue(false);
      return { ok: true, result: { cleared: true } };
    });
    await expect(read()).resolves.toEqual({ cleared: true, pendingForegroundDismiss: true });
    await expect(read()).resolves.toEqual({ cleared: false, deferred: true });
    h.trusted = false;
    await expect(read()).rejects.toThrow('PERMISSION_DENIED');
    expect(remoteInvoke).toHaveBeenCalledTimes(5);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});

describe('attachment access confirmation IPC', () => {
  const source = '/private/wechat/test.pdf';
  const payload = { deviceId: 'receiver', channel: 'maker:send', args: ['session', { content: [] }] };
  const denied = () => Object.assign(new Error('source denied'), { code: 'EPERM', syscall: 'open', path: source });
  function installReadFailure() {
    const read = vi.fn().mockRejectedValueOnce(denied()).mockResolvedValue('uploaded-ref');
    vi.mocked(rewriteOutboundMedia).mockImplementationOnce(async (_channel, args) => {
      const ref = await readWithSourceFileAccessRecovery(source, read);
      return [args[0], { content: [{ type: 'file', path: ref }] }];
    });
    return read;
  }

  it('continues the original send exactly once after selecting its source', async () => {
    const read = installReadFailure();
    h.selectFile.mockResolvedValueOnce({ canceled: false, filePaths: [source] });
    vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: 'accepted' });
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).resolves.toBe('accepted');
    expect(read).toHaveBeenCalledTimes(2);
    expect(h.selectFile).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ defaultPath: source, properties: ['openFile'] }));
    expect(remoteInvoke).toHaveBeenCalledOnce();
    expect(vi.mocked(remoteInvoke).mock.calls[0][2]).toEqual(['session', { content: [{ type: 'file', path: 'uploaded-ref' }] }]);
  });

  it('keeps uploaded bytes when a dispatched message has an uncertain result', async () => {
    const discard = vi.fn();
    vi.mocked(rewriteOutboundMedia).mockImplementationOnce(async (_channel, args) => {
      onSourceFileAccessDiscard(discard);
      return args;
    });
    vi.mocked(remoteInvoke).mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'uncertain'));
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).rejects.toThrow();
    expect(remoteInvoke).toHaveBeenCalledOnce();
    expect(discard).not.toHaveBeenCalled();
  });

  it.each(['preparing', 'dispatched'] as const)(
    'preserves a remote send across a task switch while %s', async phase => {
      const switchTask = () => senderEvents.emit(
        'did-start-navigation', {}, 'file:///app/index.html#/cc-agent/another', true, true,
      );
      if (phase === 'preparing') {
        vi.mocked(rewriteOutboundMedia).mockImplementationOnce(async (_channel, args) => {
          switchTask();
          sourceFileAccessTransferOptions().assertCurrent?.();
          return args;
        });
        vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: 'accepted' });
        await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).resolves.toBe('accepted');
      } else {
        vi.mocked(remoteInvoke).mockImplementationOnce(async () => {
          switchTask();
          throw new DeviceLinkError('INVOKE_TIMEOUT', 'uncertain');
        });
        await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).rejects.toThrow('[DEVICE_LINK_TIMEOUT] uncertain');
      }
      expect(remoteInvoke).toHaveBeenCalledOnce();
      expect(h.invalidations.size).toBe(0);
      expect(senderEvents.listenerCount('did-start-navigation')).toBe(0);
    },
  );

  it.each([false, true])('queue content edits recover only in the foreground (background=%s)', async background => {
    const read = installReadFailure();
    h.selectFile.mockResolvedValueOnce({ canceled: false, filePaths: [source] });
    vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: { sessionId: 'session', pendingQueue: [{ clientId: 'queued', files: [] }] } });
    vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: 'updated' });
    const edited = { ...payload, channel: 'maker:input:update-content', args: ['session', 'queued', { files: [{ path: source }] }], scheduling: { background } };
    if (background) {
      await expect(call(DEVICE_LINK_INVOKE.INVOKE, edited)).rejects.toThrow();
      expect(h.selectFile).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledOnce();
      expect(remoteInvoke).toHaveBeenCalledOnce();
    } else {
      await expect(call(DEVICE_LINK_INVOKE.INVOKE, edited)).resolves.toBe('updated');
      expect(h.selectFile).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
      expect(remoteInvoke).toHaveBeenCalledTimes(2);
      expect(vi.mocked(remoteInvoke).mock.calls[1][1]).toBe('maker:input:update-content');
    }
  });

  it.each(['owner', 'window', 'navigation'])('cancels the confirmed upload immediately on %s invalidation', async invalidation => {
    let attempts = 0;
    const read = vi.fn(async () => {
      if (++attempts === 1) throw denied();
      const { signal } = sourceFileAccessTransferOptions();
      expect(signal).toBeDefined();
      const cancelled = new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('UPLOAD_CANCELLED')), { once: true }));
      if (invalidation === 'owner') {
        h.ownerGeneration++;
        for (const cancel of h.invalidations) cancel();
      } else if (invalidation === 'window') senderEvents.emit('destroyed');
      else senderEvents.emit('did-start-navigation', {}, 'https://other.test', false, true);
      expect(signal!.aborted).toBe(true);
      return cancelled;
    });
    vi.mocked(rewriteOutboundMedia).mockImplementationOnce(async () => { await readWithSourceFileAccessRecovery(source, read); return []; });
    h.selectFile.mockResolvedValueOnce({ canceled: false, filePaths: [source] });
    const failure = await call(DEVICE_LINK_INVOKE.INVOKE, payload).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('PERMISSION_DENIED');
    expect(((failure as Error).cause as Error | undefined)?.message).toContain('UPLOAD_CANCELLED');
    expect(read).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(h.invalidations.size).toBe(0);
    expect(senderEvents.listenerCount('destroyed')).toBe(0);
    expect(senderEvents.listenerCount('did-start-navigation')).toBe(0);
  });

  it('keeps the transport timeout primary when the scope expired during the transfer', async () => {
    let aborted = false;
    vi.mocked(remoteInvoke).mockImplementationOnce(async () => {
      const { signal } = sourceFileAccessTransferOptions();
      h.ownerGeneration++;
      for (const cancel of h.invalidations) cancel();
      aborted = signal?.aborted === true;
      throw new DeviceLinkError('INVOKE_TIMEOUT', 'no invoke-result within 30000ms');
    });
    const failure = await call(DEVICE_LINK_INVOKE.INVOKE, payload).catch((error: unknown) => error);
    expect(aborted).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('DEVICE_LINK_TIMEOUT');
    expect((failure as Error).message).not.toContain('PERMISSION_DENIED');
    expect(((failure as Error).cause as Error | undefined)?.message).toContain('PERMISSION_DENIED');
    expect(h.loggers['device-link:ipc']?.warn).toHaveBeenCalledWith(
      'device-link send scope is no longer current',
      expect.objectContaining({ reason: 'aborted' }),
    );
  });

  it.each(['cancel', 'wrong-file', 'owner-change', 'window-closed', 'page-changed'])('does not dispatch after %s', async outcome => {
    const read = installReadFailure();
    h.selectFile.mockImplementationOnce(async () => {
      if (outcome === 'owner-change') h.ownerGeneration++;
      if (outcome === 'window-closed') h.senderDestroyed = true;
      if (outcome === 'page-changed') h.trusted = false;
      return { canceled: outcome === 'cancel', filePaths: [outcome === 'wrong-file' ? '/private/other.pdf' : source] };
    });
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('reports the destroyed sender without reading frame properties after destruction', async () => {
    installReadFailure();
    h.selectFile.mockImplementationOnce(async () => { h.senderDestroyed = true; return { canceled: false, filePaths: [source] }; });
    const failure = await call(DEVICE_LINK_INVOKE.INVOKE, payload).catch((error: unknown) => error);
    expect((failure as Error).message).not.toContain('Object has been destroyed');
    expect(h.loggers['device-link:ipc']?.warn).toHaveBeenCalledWith(
      'device-link send scope is no longer current',
      expect.objectContaining({ reason: 'sender-destroyed' }),
    );
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('rejects an untrusted sender before opening a picker or forwarding', async () => {
    h.trusted = false;
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.selectFile).not.toHaveBeenCalled();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('keeps background sends noninteractive', async () => {
    const read = installReadFailure();
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, { ...payload, scheduling: { background: true } })).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
    expect(h.selectFile).not.toHaveBeenCalled();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });
});

it('rejects Renderer-supplied remote Skill approval before forwarding any request', async () => {
  await expect(call(DEVICE_LINK_INVOKE.INVOKE, {
    deviceId: 'private-peer', channel: 'maker:remote-resources:invoke',
    args: [{ collectionId: 'skills', actionId: 'management:answer', input: { accepted: true } }],
  })).rejects.toThrow('PERMISSION_DENIED');
  expect(remoteInvoke).not.toHaveBeenCalled();
});

it.each([1_000, 30_000])('flushes completed calls on quit after %i ms without duplicate summaries', async (elapsed) => {
  vi.useFakeTimers();
  try {
    const payload = { deviceId: 'private-peer', channel: 'local-db:sessions:list', args: [] };
    vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: true, result: [] });
    await call(DEVICE_LINK_INVOKE.INVOKE, payload);
    vi.mocked(remoteInvoke).mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'offline'));
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, payload)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    await vi.advanceTimersByTimeAsync(elapsed);
    const quit = h.quitHandlers.get('device-link-ipc-diagnostics');
    expect(quit?.phase).toBe('sync');
    quit!.fn();
    const summaries = h.diagnosticsInfo.mock.calls.filter(([event]) => event.startsWith('transport summary'));
    expect(summaries.map(([event, fields]) => [event, fields.code, fields.completed])).toEqual([
      ['transport summary', 'NOT_CONNECTED', 1], ['transport summary ok', undefined, 1],
    ]);
    const count = h.diagnosticsInfo.mock.calls.length;
    quit!.fn();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.diagnosticsInfo).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('records the originating window and raw error before the IPC adapter maps it', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(remoteInvoke).mockRejectedValueOnce(new DeviceLinkError('BACKPRESSURE', 'private failure'));
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, {
      deviceId: 'private-peer', channel: 'local-db:sessions:list', args: ['private argument'],
    })).rejects.toThrow('DEVICE_LINK_BUSY');
    expect(h.diagnosticsInfo).toHaveBeenCalledWith('transport first failure', expect.objectContaining({
      windowId: 42, operation: 'invoke', channel: 'local-db:sessions:list', code: 'BACKPRESSURE', completed: 1,
    }));
    expect(JSON.stringify(h.diagnosticsInfo.mock.calls)).not.toContain('private');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.diagnosticsInfo).toHaveBeenCalledWith('transport summary', expect.objectContaining({ code: 'BACKPRESSURE', completed: 1 }));
  } finally {
    vi.useRealTimers();
  }
});

it('reports the live dial evidence of the peer a request could not reach', async () => {
  vi.useFakeTimers();
  const recorder = vi.fn();
  setStructuredDiagnosticRecorder(recorder);
  try {
    h.dialEvidence.mockReturnValueOnce({ reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 6, relay: 'udp', otherPeerLinked: true });
    vi.mocked(remoteInvoke).mockRejectedValueOnce(
      new DeviceLinkError('NOT_CONNECTED', 'peer is listed online but could not be reached yet'));
    await expect(call(DEVICE_LINK_INVOKE.INVOKE, {
      deviceId: 'private-peer', channel: 'local-db:sessions:list', args: [],
    })).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(h.dialEvidence).toHaveBeenCalledExactlyOnceWith('private-peer');
    expect(recorder.mock.calls.map(([event]) => event.meta)).toEqual([expect.objectContaining({
      code: 'PEER_UNREACHABLE', phase: 'NATIVE_CONNECT_TIMEOUT', disposition: 'relay-udp', connection: 'other-peer-linked', attempt: 5,
    })]);
    expect(JSON.stringify(recorder.mock.calls)).not.toContain('private-peer');
    h.quitHandlers.get('device-link-ipc-diagnostics')!.fn();
  } finally {
    setStructuredDiagnosticRecorder(null);
    vi.useRealTimers();
  }
});

describe('mirror-cache IPC 授权边界', () => {
  it('五个 channel 都已注册', () => {
    for (const [channel] of MIRROR_CACHE_CALLS) {
      expect(h.handlers.has(channel)).toBe(true);
    }
  });

  it('sender 不可信 → 每个 channel 都拒绝,且不碰缓存', async () => {
    h.trusted = false;
    for (const [channel, payload] of MIRROR_CACHE_CALLS) {
      await expect(call(channel, payload)).rejects.toThrow(/PERMISSION_DENIED/);
    }
    expect(h.cache.readMessages).not.toHaveBeenCalled();
    expect(h.cache.readMessagesWithInvalidation).not.toHaveBeenCalled();
    expect(h.cache.writeMessages).not.toHaveBeenCalled();
    expect(h.cache.readSessionList).not.toHaveBeenCalled();
    expect(h.cache.writeSessionList).not.toHaveBeenCalled();
    expect(h.cache.clearDevice).not.toHaveBeenCalled();
    expect(h.cache.clearAll).not.toHaveBeenCalled();
  });

  it('sender 可信 + 有 device-link capability → 正常放行', async () => {
    for (const [channel, payload] of MIRROR_CACHE_CALLS) {
      await expect(call(channel, payload)).resolves.toBeDefined();
    }
    expect(h.cache.readMessagesWithInvalidation).toHaveBeenCalledTimes(1);
    expect(h.cache.clearDevice).toHaveBeenCalledTimes(1);
  });

  it('无 device-link capability → 读写被拒', async () => {
    h.canUseDeviceLink = false;
    for (const [channel, payload] of MIRROR_CACHE_CALLS.filter(
      ([c]) => c !== DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR,
    )) {
      await expect(call(channel, payload)).rejects.toThrow(/PERMISSION_DENIED/);
    }
  });

  it('无 device-link capability 时 clear 仍放行(设备撤销可能发生在 capability 掉下去之后)', async () => {
    h.canUseDeviceLink = false;
    await expect(
      call(DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, { deviceId: 'dev-1' }),
    ).resolves.toEqual({ ok: true });
    expect(h.cache.clearDevice).toHaveBeenCalledWith('dev-1');
    expect(h.cache.clearAll).not.toHaveBeenCalled();
  });

  it('clear 这个 IPC 永远碰不到 clearAll(整体清理只在 main 内部)', async () => {
    await call(DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, { deviceId: 'dev-1' });
    await expect(call(DEVICE_LINK_INVOKE.MIRROR_CACHE_CLEAR, {})).rejects.toThrow(/INVALID_PARAMS/);
    expect(h.cache.clearAll).not.toHaveBeenCalled();
  });
});

describe('local control authorization IPC boundary', () => {
  const calls = [
    [DEVICE_LINK_INVOKE.SET_ENABLED, true, setRemoteControlEnabled],
    [DEVICE_LINK_INVOKE.SET_ENABLED, false, setRemoteControlEnabled],
    [
      DEVICE_LINK_INVOKE.SET_DEVICE_CONTROL_ENABLED,
      { deviceId: 'peer', enabled: true },
      setDeviceControlEnabled,
    ],
    [
      DEVICE_LINK_INVOKE.SET_DEVICE_CONTROL_ENABLED,
      { deviceId: 'peer', enabled: false },
      setDeviceControlEnabled,
    ],
    [DEVICE_LINK_INVOKE.RESTORE, { deviceId: 'peer' }, restoreController],
    [DEVICE_LINK_INVOKE.REVOKE, { deviceId: 'peer' }, revokeController],
    [DEVICE_LINK_INVOKE.DISCONNECT_ALL, undefined, disconnectAllControllers],
    [DEVICE_LINK_INVOKE.DISCONNECT_ALL, { deviceId: 'peer' }, disconnectOneController],
  ] as const;

  it.each(calls)(
    'rejects foreign senders before %s can change authority',
    async (channel, payload, effect) => {
      h.trusted = false;
      await expect(call(channel, payload)).rejects.toThrow(/PERMISSION_DENIED/);
      expect(effect).not.toHaveBeenCalled();
    },
  );

  it.each(calls)(
    'keeps %s available to the local app without another confirmation',
    async (channel, payload, effect) => {
      await call(channel, payload);
      expect(effect).toHaveBeenCalledTimes(1);
    },
  );

  it.each(calls)('still requires account capability for %s', async (channel, payload, effect) => {
    h.canUseDeviceLink = false;
    await expect(call(channel, payload)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(effect).not.toHaveBeenCalled();
  });

  it('never exposes local grants, revocation or capture IPC to remote invokes', () => {
    for (const channel of [...calls.map(([channel]) => channel), ...Object.values(DESKTOP_LOCAL), ...Object.values(LOCAL_NETWORK_LOCAL)]) {
      expect(REMOTE_INVOKE_ALLOWLIST.has(channel), channel).toBe(false);
    }
  });
});

describe('remote web page IPC', () => {
  const page = { deviceId: 'dev-1', sessionId: 'task-1', url: 'http://localhost:5173/' };

  it.each<[string, () => void]>([
    ['an untrusted sender', () => { h.trusted = false; }],
    ['an account without device links', () => { h.canUseDeviceLink = false; }],
  ])('refuses %s before contacting the other computer', async (_name, arrange) => {
    arrange();
    await expect(call(REMOTE_WEB_PAGE_OPEN, page)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it.each<['CHANNEL_NOT_ALLOWED' | 'IPC_ERROR', string, string]>([
    ['CHANNEL_NOT_ALLOWED', 'not allowed', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'],
    ['IPC_ERROR', '[WEB_TUNNEL_NOT_IN_TASK] private detail', 'WEB_TUNNEL_NOT_IN_TASK'],
  ])('reports %s from the other computer without its message', async (code, message, expected) => {
    vi.mocked(remoteInvoke).mockResolvedValueOnce({ ok: false, error: { code, message } });
    await expect(call(REMOTE_WEB_PAGE_OPEN, page)).rejects.toThrow(`[${expected}] Remote web page unavailable`);
  });

  it('refuses any address other than localhost', async () => {
    await expect(call(REMOTE_WEB_PAGE_OPEN, { ...page, url: 'http://192.0.2.10:5173/' })).rejects.toThrow(/INVALID_PARAMS/);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });
});

describe('peer-links IPC 授权边界', () => {
  it('sender 不可信 → 拒绝', async () => {
    h.trusted = false;
    await expect(call(DEVICE_LINK_INVOKE.GET_PEER_LINKS, undefined)).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('无 device-link capability → 拒绝', async () => {
    h.canUseDeviceLink = false;
    await expect(call(DEVICE_LINK_INVOKE.GET_PEER_LINKS, undefined)).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('sender 可信 + 有 capability → 原样返回主进程快照', async () => {
    await expect(call(DEVICE_LINK_INVOKE.GET_PEER_LINKS, undefined)).resolves.toEqual({
      links: [{ deviceId: 'dev-1', path: 'relay', rttMs: 12, open: true, sentAgoMs: null, receivedAgoMs: null }],
      relayRttMs: 40,
    });
  });
});

describe('removing a draft attachment while it uploads', () => {
  type Upload = { id: string; signal: AbortSignal | undefined; finish: () => void };
  const target = { deviceId: 'dev-1', sessionKey: 'draft-1', id: 'att-1' };
  let uploads: Upload[];

  const mutate = (mutation: Record<string, unknown>, deviceId = target.deviceId, windowId = 42) =>
    Promise.resolve(h.handlers.get(DEVICE_LINK_INVOKE.INVOKE)!(
      { ...EVENT, sender: Object.assign(new EventEmitter(), { id: windowId, isDestroyed: () => false, mainFrame: FRAME }) },
      { deviceId, channel: COMPOSER_DRAFT_MUTATE_CHANNEL, args: [mutation] },
    ));
  const add = (over: Partial<typeof target> & { windowId?: number } = {}) => {
    const to = { ...target, ...over };
    return mutate({ op: 'addAttachment', sessionKey: to.sessionKey, attachment: { id: to.id } }, to.deviceId, over.windowId);
  };
  const remove = (over: Partial<typeof target> & { windowId?: number } = {}) => {
    const to = { ...target, ...over };
    return mutate({ op: 'removeAttachment', sessionKey: to.sessionKey, attachmentId: to.id }, to.deviceId, over.windowId);
  };
  const sentOps = () => vi.mocked(remoteInvoke).mock.calls.map(([, , args]) => (args[0] as { op?: string }).op ?? 'message');
  const started = (count: number) => vi.waitFor(() => expect(uploads).toHaveLength(count));

  beforeEach(() => {
    uploads = [];
    vi.mocked(remoteInvoke).mockResolvedValue({ ok: true, result: 'done' });
    vi.mocked(rewriteOutboundMedia).mockImplementation((_channel, args, _existing, signal?: AbortSignal) => {
      const mutation = args[0] as { op?: string; attachment?: { id: string } };
      if (mutation?.op === 'removeAttachment') return Promise.resolve(args);
      return new Promise((resolve, reject) => {
        uploads.push({ id: mutation?.attachment?.id ?? 'message', signal, finish: () => resolve(args) });
        signal?.addEventListener('abort', () => reject(new Error('UPLOAD_CANCELLED')), { once: true });
      });
    });
  });

  it('stops the upload, never dispatches the add, and forwards one removal', async () => {
    const adding = expect(add()).rejects.toThrow('UPLOAD_CANCELLED');
    await started(1);
    await expect(remove()).resolves.toBe('done');
    await adding;
    expect(uploads[0]!.signal?.aborted).toBe(true);
    expect(sentOps()).toEqual(['removeAttachment']);
  });

  it.each([
    ['another window', { windowId: 43 }],
    ['another device', { deviceId: 'dev-2' }],
    ['another task', { sessionKey: 'draft-2' }],
    ['another attachment', { id: 'att-2' }],
  ])('leaves the upload of %s running', async (_name, other) => {
    const removed = expect(add()).rejects.toThrow();
    const kept = add(other);
    await started(2);
    await remove();
    await removed;
    expect(uploads[1]!.signal?.aborted).toBe(false);
    uploads[1]!.finish();
    await expect(kept).resolves.toBe('done');
    expect(sentOps()).toEqual(['removeAttachment', 'addAttachment']);
  });

  it('leaves a submitted message carrying the same attachment running', async () => {
    const removed = expect(add()).rejects.toThrow();
    const sending = call(DEVICE_LINK_INVOKE.INVOKE, {
      deviceId: target.deviceId, channel: 'maker:input:enqueue', args: [target.sessionKey, { files: [{ id: target.id }] }],
    });
    await started(2);
    await remove();
    await removed;
    expect(uploads[1]!.signal?.aborted).not.toBe(true);
    uploads[1]!.finish();
    await expect(sending).resolves.toBe('done');
  });

  it('does not stop an upload restarted after the removal', async () => {
    const first = expect(add()).rejects.toThrow();
    await started(1);
    const removing = remove();
    const second = add();
    await first;
    await removing;
    await started(2);
    expect(uploads[1]!.signal?.aborted).toBe(false);
    uploads[1]!.finish();
    await expect(second).resolves.toBe('done');
    expect(sentOps()).toEqual(['removeAttachment', 'addAttachment']);
  });

  it.each(['applied', 'lost'])('waits for a dispatched add to be %s before forwarding the removal', async outcome => {
    let settle!: () => void;
    vi.mocked(remoteInvoke).mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'applied'
        ? resolve({ ok: true, result: 'added' }) : reject(new DeviceLinkError('INVOKE_TIMEOUT', 'uncertain'));
    }));
    const adding = add().catch((error: Error) => error.message);
    await started(1);
    uploads[0]!.finish();
    await vi.waitFor(() => expect(sentOps()).toEqual(['addAttachment']));
    const removing = remove();
    const repeated = remove();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sentOps()).toEqual(['addAttachment']);
    settle();
    expect(await adding).toBe(outcome === 'applied' ? 'added' : '[DEVICE_LINK_TIMEOUT] uncertain');
    await Promise.all([removing, repeated]);
    expect(sentOps()).toEqual(['addAttachment', 'removeAttachment', 'removeAttachment']);
  });

  const holdFirstAdd = async () => {
    let settle!: (outcome: string) => void;
    vi.mocked(remoteInvoke).mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = (outcome) => outcome === 'applied'
        ? resolve({ ok: true, result: 'added' }) : reject(new DeviceLinkError('INVOKE_TIMEOUT', 'uncertain'));
    }));
    const adding = add().catch(() => 'lost');
    await started(1);
    uploads[0]!.finish();
    await vi.waitFor(() => expect(sentOps()).toEqual(['addAttachment']));
    return { adding, settle };
  };

  it.each(['applied', 'lost'])('drops repeated waiting removals once a newer add is sent and the old add is %s', async outcome => {
    const { adding, settle } = await holdFirstAdd();
    const removals = [remove(), remove()];
    const restored = add();
    await started(2);
    uploads[1]!.finish();
    await expect(restored).resolves.toBe('done');
    settle(outcome);
    await adding;
    await expect(Promise.all(removals)).resolves.toEqual(Array(2).fill({ applied: false, draft: null, revision: 0 }));
    expect(uploads[1]!.signal?.aborted).toBe(false);
    expect(sentOps()).toEqual(['addAttachment', 'addAttachment']);
    await expect(remove()).resolves.toBe('done');
    expect(sentOps()).toEqual(['addAttachment', 'addAttachment', 'removeAttachment']);
  });

  it('sends the waiting removal ahead of a newer add that is still uploading', async () => {
    const { adding, settle } = await holdFirstAdd();
    const removing = remove();
    const restored = add();
    await started(2);
    settle('applied');
    await adding;
    await expect(removing).resolves.toBe('done');
    expect(uploads[1]!.signal?.aborted).toBe(false);
    uploads[1]!.finish();
    await restored;
    expect(sentOps()).toEqual(['addAttachment', 'removeAttachment', 'addAttachment']);
  });

  it.each([
    ['another window', { windowId: 43 }],
    ['another device', { deviceId: 'dev-2' }],
    ['another task', { sessionKey: 'draft-2' }],
    ['another attachment', { id: 'att-2' }],
  ])('still forwards the waiting removal after a newer add for %s', async (_name, other) => {
    const { adding, settle } = await holdFirstAdd();
    const removing = remove();
    const unrelated = add(other);
    await started(2);
    uploads[1]!.finish();
    await unrelated;
    settle('applied');
    await adding;
    await expect(removing).resolves.toBe('done');
    expect(sentOps()).toEqual(['addAttachment', 'addAttachment', 'removeAttachment']);
  });

  it('still forwards the waiting removal when the newer add never leaves this device', async () => {
    const { adding, settle } = await holdFirstAdd();
    const removing = remove();
    vi.mocked(rewriteOutboundMedia).mockRejectedValueOnce(new Error('disk'));
    await expect(add()).rejects.toThrow();
    settle('applied');
    await adding;
    await expect(removing).resolves.toBe('done');
    expect(sentOps()).toEqual(['addAttachment', 'removeAttachment']);
  });

  it.each(['done', 'failed'])('forwards a removal normally once the upload has already %s', async outcome => {
    if (outcome === 'failed') vi.mocked(rewriteOutboundMedia).mockRejectedValueOnce(new Error('disk'));
    const adding = add().catch(() => 'failed');
    if (outcome === 'done') { await started(1); uploads[0]!.finish(); }
    expect(await adding).toBe(outcome);
    await expect(remove()).resolves.toBe('done');
    await expect(remove()).resolves.toBe('done');
    expect(sentOps().filter(op => op === 'removeAttachment')).toHaveLength(2);
  });

  it.each([
    ['NOT_CONNECTED', true, 'DEVICE_LINK_TIMEOUT'],
    ['PEER_RESET', true, 'DEVICE_LINK_TIMEOUT'],
    ['NOT_CONNECTED', false, 'DEVICE_LINK_NOT_CONNECTED'],
    ['ACCESS_REVOKED', true, 'DEVICE_LINK_ACCESS_REVOKED'],
  ] as const)('reports an add interrupted by %s (already written: %s) as %s', async (code, inFlight, reported) => {
    vi.mocked(remoteInvoke).mockImplementationOnce(async () => {
      throw Object.assign(new DeviceLinkError(code, 'interrupted'), { inFlight });
    });
    const adding = expect(add()).rejects.toThrow(`[${reported}]`);
    await started(1);
    uploads[0]!.finish();
    await adding;
  });

  it('does not forward a waiting removal after the account changes', async () => {
    let settle!: () => void;
    vi.mocked(remoteInvoke).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve({ ok: true, result: 'added' }); }));
    const adding = add();
    await started(1);
    uploads[0]!.finish();
    await vi.waitFor(() => expect(sentOps()).toEqual(['addAttachment']));
    const removing = expect(remove()).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    h.ownerScope = 'cloud:owner-y:2';
    const other = add();
    await started(2);
    settle();
    await adding;
    await removing;
    expect(uploads[1]!.signal?.aborted).toBe(false);
    uploads[1]!.finish();
    await other;
    expect(sentOps()).toEqual(['addAttachment', 'addAttachment']);
  });

  describe('after the bytes already reached the other device', () => {
    const ref = 'cindy-peer-attach://synthetic';
    let retained: () => void;
    const upload = async () => {
      vi.mocked(tryUploadPeerAttachment).mockResolvedValueOnce(ref);
      vi.mocked(rewriteOutboundMedia).mockImplementationOnce(async (_channel, args, _existing, signal?: AbortSignal) => {
        await h.peerUpload!(Buffer.from('synthetic'), 'image/png', signal);
        await new Promise<void>(resolve => { retained = resolve; });
        signal?.throwIfAborted();
        return args;
      });
      const adding = add().then(() => 'added', () => 'failed');
      await vi.waitFor(() => expect(retained).toBeTypeOf('function'));
      return { adding };
    };
    beforeEach(() => { retained = undefined as never; });

    it('releases the upload once when it is removed before being sent', async () => {
      const { adding } = await upload();
      const removing = remove();
      retained();
      expect(await adding).toBe('failed');
      await removing;
      expect(vi.mocked(releaseUploadedPeerAttachment).mock.calls).toEqual([['dev-1', ref]]);
      expect(sentOps()).toEqual(['removeAttachment']);
    });

    it.each(['applied', 'lost'])('never releases an upload that was sent and then %s', async outcome => {
      if (outcome === 'lost') vi.mocked(remoteInvoke).mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'uncertain'));
      const { adding } = await upload();
      retained();
      expect(await adding).toBe(outcome === 'applied' ? 'added' : 'failed');
      await remove();
      expect(releaseUploadedPeerAttachment).not.toHaveBeenCalled();
    });

    it('leaves the upload alone after the account changes', async () => {
      const { adding } = await upload();
      const removing = remove().catch(() => undefined);
      h.ownerScope = 'cloud:owner-y:2';
      retained();
      expect(await adding).toBe('failed');
      await removing;
      expect(releaseUploadedPeerAttachment).not.toHaveBeenCalled();
    });

    it('does not release a reference that was already on the other device', async () => {
      vi.mocked(rewriteOutboundMedia).mockRejectedValueOnce(new Error('disk'));
      await expect(mutate({
        op: 'addAttachment', sessionKey: target.sessionKey, attachment: { id: target.id, remoteRef: ref },
      })).rejects.toThrow();
      expect(releaseUploadedPeerAttachment).not.toHaveBeenCalled();
    });
  });
});
