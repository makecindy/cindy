import { EventEmitter } from 'node:events';
import {
  AgentNetSocket,
  NativeTransport,
  type NativeEnginePort,
} from '@cindy/agent-net/portable';
import {
  createPrivateNetwork,
  generateIdentity,
  issueCertificate,
  verifyCertificate,
} from '@cindy/agent-net-relay';
import {
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  DeviceLinkClient,
  MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES,
  PROTOCOL_VERSION,
  SSH_ACCESS_CHANNEL,
  SSH_TUNNEL_CHANNEL,
  WEB_TUNNEL_CHANNEL,
  isTransportSkipPayload,
  parseTransportPayload,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type Envelope,
  type WsLike,
} from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  accessEpoch: 'epoch-1',
  accessEpochUnavailable: false,
  changeEpochOnSettingsRead: false,
  access: null as null | { shareId: string; memberId: string; providerId: string },
  settings: {
    remoteControlEnabled: true,
    remoteTerminalEnabled: true,
    keepAwake: false,
    revokedControllers: [] as string[],
    disabledControlDeviceIds: [] as string[],
  },
  sshTarget: null as null | { handleRemote: ReturnType<typeof vi.fn> },
  sshTunnel: null as null | {
    handle: ReturnType<typeof vi.fn>;
    controllerGone: ReturnType<typeof vi.fn>;
    closeAll: ReturnType<typeof vi.fn>;
  },
  webTunnel: null as null | {
    handle: ReturnType<typeof vi.fn>;
    controllerGone: ReturnType<typeof vi.fn>;
    closeAll: ReturnType<typeof vi.fn>;
    sessionEnded: ReturnType<typeof vi.fn>;
  },
  remoteTerminal: null as null | {
    handleInvoke: ReturnType<typeof vi.fn>;
    controllerGone: ReturnType<typeof vi.fn>;
    closeAll: ReturnType<typeof vi.fn>;
    isTerminalEnabled?: () => boolean;
  },
}));

vi.mock('electron-store', () => ({ default: class {} }));
vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/cindy-test/app',
    getPath: () => '/tmp/cindy-test',
    getVersion: () => '0.0.0-test',
  },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../settings-store.desktop', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../settings-store.desktop')>()),
  readDeviceLinkSettings: () => {
    if (state.changeEpochOnSettingsRead) { state.changeEpochOnSettingsRead = false; state.accessEpoch = 'epoch-2'; }
    return state.settings;
  },
}));
vi.mock('../deviceAccessFence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAccessFence.js')>()),
  readDeviceAccessEpoch: () => { if (state.accessEpochUnavailable) throw new Error('epoch unavailable'); return state.accessEpoch; },
}));
vi.mock('../../ssh-access/sshAccessTarget.desktop', () => ({
  currentSshAccessTarget: () => state.sshTarget,
  currentSshTunnelTarget: () => state.sshTunnel,
}));
vi.mock('../../loopback-tunnel/webTunnelTarget.desktop', () => ({
  currentWebTunnelTarget: () => state.webTunnel,
}));
vi.mock('../../terminal/remoteTerminalService.desktop', () => ({
  getDesktopRemoteTerminalService: () => state.remoteTerminal,
}));

import {
  __testing,
  dispatchDaemonBusinessInvoke,
  forgetControllerInvokeState,
  invalidateRemoteTerminalAuthorization,
  purgeRevokedController,
  runInvoke,
  setCloudPrivateInvokeHandler,
  setProviderShareAccess,
  wireInboundDispatch,
} from '../dispatch.desktop';
import { setRemoteBotSessionLookup } from '../remoteBotSessionBoundary.js';
import {
  DeviceLinkError,
  type InvokeResultPayload,
  type RemoteTerminalPushPayload,
} from '@cindy/device-link';
import { clearControllerPlatforms, setControllerPlatform } from '../controllerPlatform';
import { setSharedTaskDispatchHost } from '../sharedTaskDispatch';
import { SshAccessTargetError } from '../../ssh-access/sshAccessTargetCore';
import { SshTunnelError } from '../../ssh-access/sshTunnelTarget';
import { noteControllerAccessAllowed, noteControllerAccessDenied } from '../remoteControlAccess';
import { configureUserDataDir } from '../../userDataPath';
import { WebTunnelError } from '../../loopback-tunnel/webTunnelTarget';

const CHANNEL = 'cloud:provider-settings:v1';
const GUEST = providerShareGuestPeer('share-1', 'member-1', 'laptop');

beforeEach(() => {
  configureUserDataDir('/tmp/cindy-test');
  state.accessEpoch = 'epoch-1';
  state.accessEpochUnavailable = false;
  state.changeEpochOnSettingsRead = false;
  __testing.reset();
  clearControllerPlatforms();
  state.access = null;
  state.settings = {
    remoteControlEnabled: true,
    remoteTerminalEnabled: true,
    keepAwake: false,
    revokedControllers: [],
    disabledControlDeviceIds: [],
  };
  state.sshTarget = { handleRemote: vi.fn(async () => ({ version: 1, enabled: true })) };
  state.sshTunnel = { handle: vi.fn(async () => ({ seq: 0 })), controllerGone: vi.fn(), closeAll: vi.fn() };
  state.webTunnel = { handle: vi.fn(async () => ({ grantId: 'grant_0123456789abcdef0' })), controllerGone: vi.fn(), closeAll: vi.fn(), sessionEnded: vi.fn() };
  state.remoteTerminal = {
    handleInvoke: vi.fn(async () => ({ version: 1, enabled: true })),
    controllerGone: vi.fn(),
    closeAll: vi.fn(),
    isTerminalEnabled: () => state.settings.remoteControlEnabled && state.settings.remoteTerminalEnabled === true,
  };
  setProviderShareAccess({
    guestAccess: () => state.access,
    ensureKnown: async () => undefined,
    hasShares: () => false,
  });
});
afterEach(() => {
  __testing.reset();
  setProviderShareAccess(null);
});

describe('cloud private invoke channel', () => {
  it('rejects an authorization epoch changed between ingress and the first settings check', async () => {
    const handle = vi.fn(async () => 'should not run');
    setCloudPrivateInvokeHandler({ channel: 'cloud:personalization:v1', handle });
    state.changeEpochOnSettingsRead = true;
    const result = await runInvoke('same-account-mac', { channel: 'cloud:personalization:v1', args: [{ op: 'read' }] });
    expect(result.ok).toBe(false);
    expect(handle).not.toHaveBeenCalled();
  });
  it('does not block unrelated cloud channels when personalization authorization storage is unavailable', async () => {
    state.accessEpochUnavailable = true;
    setCloudPrivateInvokeHandler({ channel: CHANNEL, handle: async () => 'ok' });
    await expect(runInvoke('same-account-mac', { channel: CHANNEL, args: [{}] })).resolves.toEqual({ ok: true, result: 'ok' });
    setCloudPrivateInvokeHandler({ channel: 'cloud:personalization:v1', handle: async () => 'unexpected' });
    await expect(runInvoke('same-account-mac', { channel: 'cloud:personalization:v1', args: [{}] })).resolves.toMatchObject({ ok: false });
  });
  it('is not allowed when no cloud runtime registered it', async () => {
    await expect(
      runInvoke('same-account-mac', { channel: CHANNEL, args: [{ op: 'list' }] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
  });

  it('serves same-account computers only', async () => {
    const handle = vi.fn(async () => ({ version: 1 }));
    setCloudPrivateInvokeHandler({ channel: CHANNEL, handle });
    await expect(
      runInvoke('same-account-mac', { channel: CHANNEL, args: [{ op: 'list' }] }),
    ).resolves.toEqual({ ok: true, result: { version: 1 } });
    expect(handle).toHaveBeenCalledWith('same-account-mac', { op: 'list' }, expect.any(Function));

    state.access = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };
    handle.mockClear();
    await expect(
      runInvoke(GUEST, { channel: CHANNEL, args: [{ op: 'list' }] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(handle).not.toHaveBeenCalled();
  });

  it('keeps coded errors and hides others', async () => {
    setCloudPrivateInvokeHandler({
      channel: CHANNEL,
      handle: async () => {
        throw new Error('[OWNER_CHANGED] refresh');
      },
    });
    await expect(runInvoke('same-account-mac', { channel: CHANNEL, args: [{}] })).resolves.toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[OWNER_CHANGED] refresh' },
    });
    setCloudPrivateInvokeHandler({
      channel: CHANNEL,
      handle: async () => {
        throw new Error('/private/path leaked');
      },
    });
    await expect(runInvoke('same-account-mac', { channel: CHANNEL, args: [{}] })).resolves.toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[INTERNAL] cloud request failed' },
    });
  });

  it('routes each registered channel to its own handler and clears them together', async () => {
    const providers = vi.fn(async () => 'providers');
    const prompt = vi.fn(async () => 'prompt');
    setCloudPrivateInvokeHandler({ channel: CHANNEL, handle: providers });
    setCloudPrivateInvokeHandler({ channel: 'cloud:personalization:v1', handle: prompt });
    await expect(
      runInvoke('same-account-mac', { channel: 'cloud:personalization:v1', args: [{ op: 'read' }] }),
    ).resolves.toEqual({ ok: true, result: 'prompt' });
    await expect(
      runInvoke('same-account-mac', { channel: CHANNEL, args: [{ op: 'list' }] }),
    ).resolves.toEqual({ ok: true, result: 'providers' });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(providers).toHaveBeenCalledTimes(1);
    setCloudPrivateInvokeHandler(null);
    for (const channel of [CHANNEL, 'cloud:personalization:v1'])
      await expect(runInvoke('same-account-mac', { channel, args: [{}] })).resolves.toMatchObject({
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED' },
      });
  });

  it('does not open any other unlisted channel', async () => {
    setCloudPrivateInvokeHandler({ channel: CHANNEL, handle: vi.fn() });
    await expect(
      runInvoke('same-account-mac', { channel: 'cloud:other', args: [] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
  });

  it('invalidates an in-flight private write after revocation and reauthorization', async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let persisted = false;
    setCloudPrivateInvokeHandler({
      channel: 'cloud:personalization:v1',
      async handle(_controller, _raw, assertAccessCurrent) {
        entered();
        await resume;
        assertAccessCurrent?.();
        persisted = true;
      },
    });
    const save = runInvoke('same-account-mac', { channel: 'cloud:personalization:v1', args: [{ op: 'save' }] });
    await ready;
    noteControllerAccessDenied('same-account-mac');
    noteControllerAccessAllowed('same-account-mac');
    release();
    await expect(save).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('[ACCESS_REVOKED]') } });
    expect(persisted).toBe(false);
  });
});

describe('SSH access channel admission', () => {
  const call = (src: string, request: unknown = { action: 'status' }) =>
    runInvoke(src, { channel: SSH_ACCESS_CHANNEL, args: [request] });

  it('passes a same-account desktop\'s request to the target under its own device id', async () => {
    setControllerPlatform('laptop', 'darwin');
    await expect(call('laptop', { action: 'withdraw', requestId: 'r-00000001' })).resolves.toEqual({ ok: true, result: { version: 1, enabled: true } });
    expect(state.sshTarget!.handleRemote).toHaveBeenCalledWith('laptop', { action: 'withdraw', requestId: 'r-00000001' });
  });

  it('refuses guests, phones, a disabled master switch and revoked devices before the target sees them', async () => {
    state.access = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };
    await expect(call(GUEST)).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    setControllerPlatform('phone', 'ios');
    await expect(call('phone')).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    state.settings.revokedControllers = ['laptop'];
    await expect(call('laptop')).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    state.settings.remoteControlEnabled = false;
    await expect(call('studio')).resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(state.sshTarget!.handleRemote).not.toHaveBeenCalled();
  });

  it('answers SSH_ACCESS_UNAVAILABLE without a target and keeps only protocol codes from target errors', async () => {
    const target = state.sshTarget!;
    state.sshTarget = null;
    await expect(call('laptop')).resolves.toEqual({
      ok: false, error: { code: 'IPC_ERROR', message: '[SSH_ACCESS_UNAVAILABLE] ssh access is not available on this computer' },
    });
    state.sshTarget = target;
    target.handleRemote.mockRejectedValueOnce(new SshAccessTargetError('SSH_ACCESS_KEY_IN_USE', 'held by studio'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[SSH_ACCESS_KEY_IN_USE] ssh access request failed' } });
    target.handleRemote.mockRejectedValueOnce(new Error('EACCES: /home/ubuntu/.ssh/authorized_keys'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[SSH_ACCESS_UNAVAILABLE] ssh access request failed' } });
  });
});

describe('SSH tunnel channel admission', () => {
  const WRITE = { action: 'write', tunnelId: 'tunnel_0123456789abcdef', seq: 0, data: 'AA==' };
  const call = (src: string, request: unknown = WRITE) =>
    runInvoke(src, { channel: SSH_TUNNEL_CHANNEL, args: [request] });

  it('passes a same-account desktop\'s tunnel request on under its own device id', async () => {
    setControllerPlatform('laptop', 'darwin');
    await expect(call('laptop')).resolves.toEqual({ ok: true, result: { seq: 0 } });
    expect(state.sshTunnel!.handle).toHaveBeenCalledWith('laptop', WRITE);
  });

  it('refuses guests, phones, remote control turned off and revoked devices before the tunnel sees them', async () => {
    state.access = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };
    await expect(call(GUEST)).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    setControllerPlatform('phone', 'android');
    await expect(call('phone')).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    state.settings.revokedControllers = ['laptop'];
    await expect(call('laptop')).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    state.settings.remoteControlEnabled = false;
    await expect(call('studio')).resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(state.sshTunnel!.handle).not.toHaveBeenCalled();
  });

  it('answers SSH_TUNNEL_UNAVAILABLE without a tunnel target and keeps only tunnel codes from its errors', async () => {
    const tunnel = state.sshTunnel!;
    state.sshTunnel = null;
    await expect(call('laptop')).resolves.toEqual({
      ok: false, error: { code: 'IPC_ERROR', message: '[SSH_TUNNEL_UNAVAILABLE] ssh tunnel is not available on this computer' },
    });
    state.sshTunnel = tunnel;
    tunnel.handle.mockRejectedValueOnce(new SshTunnelError('SSH_TUNNEL_LIMIT', 'four open'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[SSH_TUNNEL_LIMIT] ssh tunnel request failed' } });
    tunnel.handle.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:22'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[SSH_TUNNEL_UNAVAILABLE] ssh tunnel request failed' } });
  });

  it('closes a revoked device\'s tunnels', () => {
    purgeRevokedController('laptop');
    expect(state.sshTunnel!.controllerGone).toHaveBeenCalledWith('laptop');
  });
});

describe('Web tunnel channel admission', () => {
  const AUTHORIZE = { action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 5173 };
  const call = (src: string) => runInvoke(src, { channel: WEB_TUNNEL_CHANNEL, args: [AUTHORIZE] });

  it('passes a same-account desktop\'s request on under its own device id', async () => {
    setControllerPlatform('laptop', 'darwin');
    await expect(call('laptop')).resolves.toEqual({ ok: true, result: { grantId: 'grant_0123456789abcdef0' } });
    expect(state.webTunnel!.handle).toHaveBeenCalledWith('laptop', AUTHORIZE);
  });

  it('refuses guests, phones, remote control turned off and revoked devices before any port is checked', async () => {
    state.access = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };
    await expect(call(GUEST)).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    await expect(call(sharedTaskGuestPeer('share-1', 'member-1', 'guest-laptop'))).resolves.toMatchObject({ ok: false });
    setControllerPlatform('phone', 'ios');
    await expect(call('phone')).resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    state.settings.revokedControllers = ['laptop'];
    await expect(call('laptop')).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    state.settings.remoteControlEnabled = false;
    await expect(call('studio')).resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(state.webTunnel!.handle).not.toHaveBeenCalled();
  });

  it('keeps only web tunnel codes from its errors', async () => {
    const tunnel = state.webTunnel!;
    tunnel.handle.mockRejectedValueOnce(new WebTunnelError('WEB_TUNNEL_NOT_IN_TASK', 'task-1'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[WEB_TUNNEL_NOT_IN_TASK] web tunnel request failed' } });
    tunnel.handle.mockRejectedValueOnce(new Error('SQLITE_ERROR: /home/tester/cindy.db'));
    await expect(call('laptop')).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message: '[WEB_TUNNEL_UNAVAILABLE] web tunnel request failed' } });
    state.webTunnel = null;
    await expect(call('laptop')).resolves.toMatchObject({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringMatching(/^\[WEB_TUNNEL_UNAVAILABLE\]/) } });
  });

  it('closes the pages of a revoked device and of a closed task', () => {
    purgeRevokedController('laptop');
    expect(state.webTunnel!.controllerGone).toHaveBeenCalledWith('laptop');
    const patched = (sessionId: string, patch: Record<string, unknown>) =>
      __testing.forwardPush('local-db:sessions:patched', { sessionId, patch });
    patched('renamed', { title: 'New name' });
    patched('archived', { status: 'archived' });
    patched('deleted', { status: 'deleted' });
    expect(state.webTunnel!.sessionEnded.mock.calls).toEqual([['archived'], ['deleted']]);
  });
});

describe('Remote terminal channel admission', () => {
  const SHARED_GUEST = sharedTaskGuestPeer('share-1', 'member-1', 'guest-phone');
  const call = (src: string, request: unknown = { op: 'status' }) =>
    runInvoke(src, { channel: DL_REMOTE_TERMINAL_CHANNEL, args: [request] });

  it('allows a same-account mobile device to invoke remote terminal and sanitizes errors', async () => {
    setControllerPlatform('phone', 'ios');
    await expect(call('phone', { op: 'open' })).resolves.toEqual({
      ok: true,
      result: { version: 1, enabled: true },
    });
    expect(state.remoteTerminal!.handleInvoke).toHaveBeenCalledWith(
      'phone',
      { op: 'open' },
      expect.any(Function),
    );

    state.remoteTerminal!.handleInvoke.mockRejectedValueOnce(
      new Error('[REMOTE_TERMINAL_DISABLED] disabled on host'),
    );
    await expect(call('phone', { op: 'open' })).resolves.toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED] remote terminal request failed' },
    });

    state.remoteTerminal!.handleInvoke.mockRejectedValueOnce(new Error('EACCES /secret/local/path'));
    await expect(call('phone', { op: 'open' })).resolves.toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_UNAVAILABLE] remote terminal request failed' },
    });
  });

  it('strictly refuses shared-task guests, provider-share guests, revoked devices, and disabled master switch', async () => {
    state.access = { shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic' };
    setSharedTaskDispatchHost({
      peerStatus: (source: string) => (source === SHARED_GUEST ? 'available' : 'revoked'),
      capturePeer: (source: string) =>
        source === SHARED_GUEST
          ? {
              author: {
                sharedTaskId: 'share-1',
                sessionId: 'sess-1',
                memberId: 'member-1',
                accountId: 'guest-account',
                displayName: 'Guest',
              },
              isCurrent: () => true,
              authorize: () => true,
            }
          : null,
    } as unknown as Parameters<typeof setSharedTaskDispatchHost>[0]);
    try {
      await expect(call(SHARED_GUEST, { op: 'open' })).resolves.toMatchObject({
        ok: false,
        error: { code: 'IPC_ERROR', message: expect.stringContaining('PERMISSION_DENIED') },
      });
    } finally {
      setSharedTaskDispatchHost(null);
    }
    await expect(call(GUEST, { op: 'open' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'CHANNEL_NOT_ALLOWED' },
    });
    state.settings.revokedControllers = ['phone'];
    await expect(call('phone', { op: 'open' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'ACCESS_REVOKED' },
    });
    state.settings.remoteControlEnabled = false;
    await expect(call('phone-2', { op: 'open' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'REMOTE_DISABLED' },
    });
    expect(state.remoteTerminal!.handleInvoke).not.toHaveBeenCalled();
  });

  it('invalidates cached read replies, backpressure outbox replies, and queued data pushes across toggle-off/re-enable while preserving write dedup', async () => {
    const sentResults: Array<{ dst: string; requestId: string; result: InvokeResultPayload }> = [];
    const sentPushes: Array<{ dst: string; channel: string; payload: unknown }> = [];
    let backpressureSend = false;
    const fakeClient = {
      getStatus: () => 'online',
      hasAcceptedLink: () => true,
      hasActiveLink: () => true,
      canSendPush: () => true,
      sendInvokeResult: vi.fn((dst: string, requestId: string, result: InvokeResultPayload) => {
        if (backpressureSend) {
          throw new DeviceLinkError('BACKPRESSURE', 'send queue full');
        }
        sentResults.push({ dst, requestId, result });
      }),
      sendPush: vi.fn((dst: string, channel: string, payload: unknown) => {
        sentPushes.push({ dst, channel, payload });
      }),
    };
    __testing.setActiveClient(fakeClient as unknown as Parameters<typeof __testing.setActiveClient>[0]);

    let readCount = 0;
    let writeCount = 0;
    let capturedSendPush: ((ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => void) | null = null;
    state.remoteTerminal!.handleInvoke.mockImplementation(async (_src, req, sendPush) => {
      const op = (req as { op: string }).op;
      if (op === 'open') {
        capturedSendPush = sendPush;
        return { version: 1, sessionId: 'term_12345678', generation: 'g1', shellId: 'zsh', shellDisplayName: 'zsh', pid: 1, cwd: '/tmp', cols: 80, rows: 24, cursor: 0, status: 'running', exit: null, reattached: false };
      }
      if (op === 'read') {
        readCount += 1;
        return { version: 1, sessionId: 'term_12345678', generation: 'g1', chunks: [{ seq: readCount, data: `SECRET_${readCount}` }], cursor: readCount, hasMore: false, resetRequired: false, truncated: false, droppedBytes: 0, exit: null };
      }
      if (op === 'write') {
        writeCount += 1;
        return { ok: true };
      }
      return { ok: true };
    });

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-read-1', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
    });
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-1', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: 'echo hi\r' }],
    });
    expect(readCount).toBe(1);
    expect(writeCount).toBe(1);

    state.settings.remoteTerminalEnabled = false;
    invalidateRemoteTerminalAuthorization();
    state.settings.remoteTerminalEnabled = true;

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-read-1', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
    });
    expect(readCount).toBe(2);
    expect(JSON.stringify(sentResults[sentResults.length - 1]!.result)).not.toContain('SECRET_1');

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-1', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: 'echo hi\r' }],
    });
    expect(writeCount).toBe(1);

    backpressureSend = true;
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-read-bp', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
    });
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    state.settings.remoteTerminalEnabled = false;
    invalidateRemoteTerminalAuthorization();
    state.settings.remoteTerminalEnabled = true;
    backpressureSend = false;

    const beforeFlush = sentResults.length;
    __testing.flushRemoteInvokeResultOutbox();
    expect(sentResults.length).toBe(beforeFlush + 1);
    const flushed = sentResults[sentResults.length - 1]!;
    expect(flushed.requestId).toBe('req-read-bp');
    expect(flushed.result).toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: expect.stringContaining('REMOTE_TERMINAL_DISABLED') },
    });

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-open-1', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'open' }],
    });
    expect(capturedSendPush).not.toBeNull();

    let releaseBotCheck!: () => void;
    const botGate = new Promise<'ordinary'>((resolve) => {
      releaseBotCheck = () => resolve('ordinary');
    });
    setRemoteBotSessionLookup(() => botGate);
    try {
      capturedSendPush!(DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'data', seq: 1, chunk: 'SHOULD_NOT_DELIVER_AFTER_DISABLE' },
      });
      state.settings.remoteTerminalEnabled = false;
      invalidateRemoteTerminalAuthorization();
      state.settings.remoteTerminalEnabled = true;

      capturedSendPush!(DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'closed', reason: 'disabled' },
      });

      releaseBotCheck?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(
        sentPushes.some(
          (p) =>
            p.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL &&
            JSON.stringify(p.payload).includes('SHOULD_NOT_DELIVER_AFTER_DISABLE'),
        ),
      ).toBe(false);
      expect(
        sentPushes.some(
          (p) =>
            p.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL &&
            (p.payload as RemoteTerminalPushPayload).event.type === 'closed',
        ),
      ).toBe(true);
    } finally {
      setRemoteBotSessionLookup(null);
    }
  });

  it('drops stale outbox reply when remote terminal toggles OFF->ON while bot authorization is pending, and fails closed when auth epoch is missing', async () => {
    const sentResults: Array<{ dst: string; requestId: string; result: InvokeResultPayload }> = [];
    let backpressureSend = true;
    const fakeClient = {
      getStatus: () => 'online',
      hasAcceptedLink: () => true,
      hasActiveLink: () => true,
      canSendPush: () => true,
      sendInvokeResult: vi.fn((dst: string, requestId: string, result: InvokeResultPayload) => {
        if (backpressureSend) {
          throw new DeviceLinkError('BACKPRESSURE', 'send queue full');
        }
        sentResults.push({ dst, requestId, result });
      }),
      sendPush: vi.fn(),
    };
    __testing.setActiveClient(fakeClient as unknown as Parameters<typeof __testing.setActiveClient>[0]);

    state.remoteTerminal!.handleInvoke.mockResolvedValueOnce({
      version: 1,
      sessionId: 'term_12345678',
      generation: 'g1',
      chunks: [{ seq: 1, data: 'TOP_SECRET_BEFORE_REVOKE' }],
      cursor: 1,
      hasMore: false,
      resetRequired: false,
      truncated: false,
      droppedBytes: 0,
      exit: null,
    });

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-read-bot-race', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
    });
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    let releaseBotCheck!: () => void;
    const botGate = new Promise<'ordinary'>((resolve) => {
      releaseBotCheck = () => resolve('ordinary');
    });
    backpressureSend = false;
    setRemoteBotSessionLookup(() => botGate);
    try {
      __testing.flushRemoteInvokeResultOutbox();

      state.settings.remoteTerminalEnabled = false;
      invalidateRemoteTerminalAuthorization();
      state.settings.remoteTerminalEnabled = true;

      releaseBotCheck();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(JSON.stringify(sentResults)).not.toContain('TOP_SECRET_BEFORE_REVOKE');

      __testing.flushRemoteInvokeResultOutbox();
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
      const delivered = sentResults.find((r) => r.requestId === 'req-read-bot-race');
      expect(delivered?.result).toMatchObject({
        ok: false,
        error: { code: 'IPC_ERROR', message: expect.stringContaining('REMOTE_TERMINAL_DISABLED') },
      });
    } finally {
      setRemoteBotSessionLookup(null);
    }

    const beforeMissingEpoch = sentResults.length;
    __testing.sendInvokeResultSafe(
      fakeClient as never,
      'phone',
      'req-read-missing-epoch',
      {
        ok: true,
        result: {
          version: 1,
          sessionId: 'term_12345678',
          generation: 'g1',
          chunks: [{ seq: 2, data: 'MISSING_EPOCH_SECRET' }],
          cursor: 2,
          hasMore: false,
          resetRequired: false,
          truncated: false,
          droppedBytes: 0,
          exit: null,
        },
      },
      DL_REMOTE_TERMINAL_CHANNEL,
      [{ op: 'read', sessionId: 'term_12345678', cursor: 1 }],
      undefined,
      false,
      undefined,
    );
    expect(sentResults.length).toBe(beforeMissingEpoch + 1);
    expect(sentResults[sentResults.length - 1]!.result).toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: expect.stringContaining('REMOTE_TERMINAL_DISABLED') },
    });
    expect(JSON.stringify(sentResults)).not.toContain('MISSING_EPOCH_SECRET');
  });

  it('deduplicates retried terminal writes without retaining plaintext input in dedup cache or outbox', async () => {
    const sentResults: Array<{ dst: string; requestId: string; result: InvokeResultPayload }> = [];
    let backpressureSend = false;
    const fakeClient = {
      getStatus: () => 'online',
      hasAcceptedLink: () => true,
      hasActiveLink: () => true,
      canSendPush: () => true,
      sendInvokeResult: vi.fn((dst: string, requestId: string, result: InvokeResultPayload) => {
        if (backpressureSend) {
          throw new DeviceLinkError('BACKPRESSURE', 'send queue full');
        }
        sentResults.push({ dst, requestId, result });
      }),
      sendPush: vi.fn(),
    };
    __testing.setActiveClient(fakeClient as unknown as Parameters<typeof __testing.setActiveClient>[0]);

    let writeCount = 0;
    state.remoteTerminal!.handleInvoke.mockImplementation(async () => {
      writeCount += 1;
      return { ok: true };
    });

    const maskedSecret = 'MASKED_SECRET_TOKEN_999\r';
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-secret', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: maskedSecret }],
    });
    expect(writeCount).toBe(1);

    const cached = __testing.completedRemoteInvokeResultSnapshot('phone', 'req-write-secret');
    expect(cached).toBeDefined();
    expect('args' in (cached as object)).toBe(false);
    expect(cached?.remoteTerminalOp).toBe('write');
    expect(cached?.fingerprint.startsWith('sha256:')).toBe(true);
    expect(JSON.stringify(cached)).not.toContain('MASKED_SECRET_TOKEN_999');

    state.settings.remoteTerminalEnabled = false;
    invalidateRemoteTerminalAuthorization();
    state.settings.remoteTerminalEnabled = true;

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-secret', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: maskedSecret }],
    });
    expect(writeCount).toBe(1);
    expect(sentResults[sentResults.length - 1]!.result).toEqual({ ok: true, result: { ok: true } });

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-secret', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: 'DIFFERENT_INPUT\r' }],
    });
    expect(writeCount).toBe(1);
    expect(sentResults[sentResults.length - 1]!.result).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL', message: 'request id reused with different payload' },
    });

    backpressureSend = true;
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-bp', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: 'BACKPRESSURE_SECRET_42\r' }],
    });
    const queued = __testing.remoteInvokeResultOutboxSnapshot('phone', 'req-write-bp');
    expect(queued).toBeDefined();
    expect(JSON.stringify(queued)).not.toContain('BACKPRESSURE_SECRET_42');
  });

  it('passes pre-wire OutboundSendGuard to transport for output-bearing terminal replies/pushes and scrubs pending queue on revoke', async () => {
    const capturedInvokeGuards: Array<{
      requestId: string;
      guard?: { isAuthorized: () => boolean; revokedPayload?: InvokeResultPayload; authEpoch?: number };
    }> = [];
    const capturedPushGuards: Array<{
      eventType: string;
      guard?: { isAuthorized: () => boolean; authEpoch?: number };
    }> = [];
    const scrubUnauthorizedPending = vi.fn();

    const fakeClient = {
      getStatus: () => 'online',
      hasAcceptedLink: () => true,
      hasActiveLink: () => true,
      canSendPush: () => true,
      scrubUnauthorizedPending,
      sendInvokeResult: vi.fn(
        (
          _dst: string,
          requestId: string,
          _result: InvokeResultPayload,
          guard?: { isAuthorized: () => boolean; revokedPayload?: InvokeResultPayload; authEpoch?: number },
        ) => {
          capturedInvokeGuards.push({ requestId, guard });
        },
      ),
      sendPush: vi.fn(
        (
          _dst: string,
          _channel: string,
          payload: unknown,
          _ownerStamp?: unknown,
          guard?: { isAuthorized: () => boolean; authEpoch?: number },
        ) => {
          const evType = (payload as RemoteTerminalPushPayload)?.event?.type ?? 'unknown';
          capturedPushGuards.push({ eventType: evType, guard });
        },
      ),
    };
    __testing.setActiveClient(fakeClient as unknown as Parameters<typeof __testing.setActiveClient>[0]);

    let capturedSendPush: ((ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => void) | null = null;
    state.remoteTerminal!.handleInvoke.mockImplementation(async (_src, req, sendPush) => {
      const op = (req as { op: string }).op;
      if (op === 'open') {
        capturedSendPush = sendPush;
        return { version: 1, sessionId: 'term_12345678', generation: 'g1', shellId: 'zsh', shellDisplayName: 'zsh', pid: 1, cwd: '/tmp', cols: 80, rows: 24, cursor: 0, status: 'running', exit: null, reattached: false };
      }
      if (op === 'read') {
        return { version: 1, sessionId: 'term_12345678', generation: 'g1', chunks: [{ seq: 1, data: 'OUT' }], cursor: 1, hasMore: false, resetRequired: false, truncated: false, droppedBytes: 0, exit: null };
      }
      return { ok: true };
    });

    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-open-guard', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'open' }],
    });
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-read-guard', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
    });
    await __testing.handleInvoke(fakeClient as never, 'phone', 'req-write-guard', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'write', sessionId: 'term_12345678', data: 'ls\r' }],
    });

    const readGuard = capturedInvokeGuards.find((g) => g.requestId === 'req-read-guard')?.guard;
    const writeGuard = capturedInvokeGuards.find((g) => g.requestId === 'req-write-guard')?.guard;
    expect(readGuard).toBeDefined();
    expect(readGuard!.isAuthorized()).toBe(true);
    expect(readGuard!.revokedPayload).toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: expect.stringContaining('REMOTE_TERMINAL_DISABLED') },
    });
    expect(writeGuard).toBeUndefined();

    capturedSendPush!(DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
      sessionId: 'term_12345678',
      generation: 'g1',
      event: { type: 'data', seq: 1, chunk: 'LIVE' },
    });
    capturedSendPush!(DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
      sessionId: 'term_12345678',
      generation: 'g1',
      event: { type: 'closed', reason: 'disabled' },
    });

    const dataPushGuard = capturedPushGuards.find((g) => g.eventType === 'data')?.guard;
    const closedPushGuard = capturedPushGuards.find((g) => g.eventType === 'closed')?.guard;
    expect(dataPushGuard).toBeDefined();
    expect(dataPushGuard!.isAuthorized()).toBe(true);
    expect(closedPushGuard).toBeUndefined();

    state.settings.remoteTerminalEnabled = false;
    invalidateRemoteTerminalAuthorization();
    state.settings.remoteTerminalEnabled = true;

    expect(scrubUnauthorizedPending).toHaveBeenCalledTimes(1);
    expect(readGuard!.isAuthorized()).toBe(false);
    expect(dataPushGuard!.isAuthorized()).toBe(false);
  });

  it('invalidates and scrubs queued remote-terminal frames on single-device revocation (even after re-authorization) while keeping reverse control and other peers intact', async () => {
    const sentFrames: Envelope[] = [];
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const cb of handlers.get(event) ?? []) cb(...args);
    };
    const fakeWs: WsLike & { bufferedAmount: number } = {
      bufferedAmount: 0,
      send(data: string) {
        sentFrames.push(JSON.parse(data) as Envelope);
      },
      close() {},
      on(event: string, cb: (...args: any[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(cb);
        handlers.set(event, list);
      },
    };

    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok',
      getHello: () => ({
        deviceId: 'host-1',
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: () => {
        setTimeout(() => {
          emit('open');
          emit('message', JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: { serverProtocolVersion: PROTOCOL_VERSION, userId: 'u1', deviceId: 'host-1', serverTime: Date.now() },
          }));
        }, 0);
        return fakeWs;
      },
      timing: { transportRetryIntervalMs: 10 },
    });

    const unwire = wireInboundDispatch(client as never);
    try {
      client.start();
      await vi.waitFor(() => {
        expect(client.getStatus()).toBe('online');
      });

      for (const peerId of ['phone-revoked', 'phone-other']) {
        emit('message', JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: `open-${peerId}`,
          src: peerId,
          dst: 'host-1',
          payload: {
            controllerName: peerId,
            protocolVersion: 1,
            appVersion: '1.0.0',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          },
        }));
      }
      await vi.waitFor(() => {
        expect(sentFrames.filter((f) => f.kind === 'link-accept')).toHaveLength(2);
      });
      const outboundOpen = client.openLink('phone-revoked', {
        controllerName: 'Host',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      });
      await vi.waitFor(() => {
        expect(sentFrames.some((f) => f.kind === 'link-open' && f.dst === 'phone-revoked')).toBe(true);
      });
      const outboundOpenId = sentFrames.find((f) => f.kind === 'link-open' && f.dst === 'phone-revoked')!.id!;
      emit('message', JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: outboundOpenId,
        src: 'phone-revoked',
        dst: 'host-1',
        payload: {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      }));
      await outboundOpen;
      sentFrames.length = 0;

      const pushByPeer = new Map<string, (ch: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: RemoteTerminalPushPayload) => void>();
      state.remoteTerminal!.handleInvoke.mockImplementation(async (src, req, sendPush) => {
        pushByPeer.set(src, sendPush);
        const op = (req as { op: string }).op;
        if (op === 'read') {
          return {
            version: 1,
            sessionId: `term-${src}`,
            generation: 'g1',
            chunks: [{ seq: 1, data: src === 'phone-revoked' ? 'SENSITIVE_PHONE_A' : 'SAFE_PHONE_B' }],
            cursor: 1,
            hasMore: false,
            resetRequired: false,
            truncated: false,
            droppedBytes: 0,
            exit: null,
          };
        }
        return { ok: true };
      });

      fakeWs.bufferedAmount = Math.floor(MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES * 0.8);

      await __testing.handleInvoke(client as never, 'phone-revoked', 'req-read-a', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'read', sessionId: 'term-phone-revoked', cursor: 0 }],
      });
      pushByPeer.get('phone-revoked')!(DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
        sessionId: 'term-phone-revoked',
        generation: 'g1',
        event: { type: 'data', seq: 2, chunk: 'LIVE_PHONE_A' },
      });
      const reverseInvoke = client.invoke('phone-revoked', {
        channel: 'maker:provider:list',
        args: [],
      }, 5_000).catch(() => undefined);

      await __testing.handleInvoke(client as never, 'phone-other', 'req-read-b', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'read', sessionId: 'term-phone-other', cursor: 0 }],
      });

      expect(sentFrames).toHaveLength(0);

      state.settings.revokedControllers = ['phone-revoked'];
      client.closeLink('phone-revoked', 'revoked', 'inbound');
      forgetControllerInvokeState('phone-revoked');
      purgeRevokedController('phone-revoked');
      state.settings.revokedControllers = [];

      fakeWs.bufferedAmount = 0;
      await vi.waitFor(() => {
        const toRevoked = sentFrames.filter((f) => f.dst === 'phone-revoked');
        const toOther = sentFrames.filter((f) => f.dst === 'phone-other');
        expect(toRevoked.some((f) => f.kind === 'invoke')).toBe(true);
        expect(toRevoked.some((f) => f.kind === 'invoke-result' && f.id === 'req-read-a')).toBe(true);
        expect(toOther.some((f) => f.kind === 'invoke-result' && f.id === 'req-read-b')).toBe(true);
      });

      const revokedText = JSON.stringify(sentFrames.filter((f) => f.dst === 'phone-revoked'));
      expect(revokedText).not.toContain('SENSITIVE_PHONE_A');
      expect(revokedText).not.toContain('LIVE_PHONE_A');

      const decodePeerFrames = (peerId: string) =>
        sentFrames
          .filter((f) => f.dst === peerId)
          .map((f) => {
            const parsed = parseTransportPayload(f.payload);
            return {
              kind: f.kind,
              id: f.id,
              body: parsed ? JSON.parse(parsed.data) : f.payload,
            };
          });

      const revokedDecoded = decodePeerFrames('phone-revoked');
      expect(revokedDecoded).toContainEqual(
        expect.objectContaining({
          kind: 'invoke-result',
          id: 'req-read-a',
          body: expect.objectContaining({
            ok: false,
            error: expect.objectContaining({
              message: expect.stringContaining('REMOTE_TERMINAL_DISABLED'),
            }),
          }),
        }),
      );
      expect(revokedDecoded.some((m) => isTransportSkipPayload(m.body))).toBe(true);
      expect(revokedDecoded).toContainEqual(
        expect.objectContaining({
          kind: 'invoke',
          body: expect.objectContaining({ channel: 'maker:provider:list' }),
        }),
      );

      const otherDecoded = decodePeerFrames('phone-other');
      expect(JSON.stringify(otherDecoded)).toContain('SAFE_PHONE_B');

      client.stop();
      await reverseInvoke;
    } finally {
      unwire();
      client.stop();
    }
  });

  it.each(['zero-bytes', 'prefix-short-write'] as const)(
    'preserves handoffOnClose when Desktop pre-sanitizes an in-flight read reply on a non-reliable peer (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const encodeBinaryIo = (value: unknown, payload: Uint8Array[] = []): Uint8Array => {
        const header = Buffer.from(JSON.stringify(value), 'utf8');
        const len = Buffer.alloc(4);
        len.writeUInt32LE(header.length, 0);
        return Buffer.concat([len, header, ...payload]);
      };
      const parseDataFrames = (rawStreams: Map<number, Buffer[]>): Envelope[] => {
        const parsed: Envelope[] = [];
        for (const chunks of rawStreams.values()) {
          const joined = Buffer.concat(chunks);
          if (joined.length === 0 || joined[0] !== 0x44) continue;
          let pos = 1;
          while (pos + 4 <= joined.length) {
            const len = joined.readUInt32BE(pos);
            pos += 4;
            if (pos + len > joined.length) {
              throw new Error(`Truncated frame on replacement receiver: need ${len}, have ${joined.length - pos}`);
            }
            parsed.push(JSON.parse(joined.subarray(pos, pos + len).toString('utf8')) as Envelope);
            pos += len;
          }
          expect(pos).toBe(joined.length);
        }
        return parsed;
      };

      const host = generateIdentity(`a-host-dt-presan-${mode}`);
      const phone = generateIdentity(`z-phone-dt-presan-${mode}`);
      const { root, bootstrap } = createPrivateNetwork(`Desktop presanitize ${mode}`, host);
      const phoneView = {
        certificate: issueCertificate(root, {
          networkId: bootstrap.networkId,
          subject: bootstrap.ownerCertificate.subject,
          identity: phone,
          role: 'member',
        }),
        name: 'Phone',
        online: true,
        remoteControlEnabled: true,
        capabilities: [],
      };
      const uplink = Object.assign(new EventEmitter(), {
        kind: 'agent-net' as const,
        devices: [phoneView],
        delegations: [],
        send() {},
        presence() {},
        onDatagram() {},
        close() {},
      });

      const frameEnvelope = (env: Envelope): Uint8Array => {
        const body = Buffer.from(JSON.stringify(env), 'utf8');
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(body.length, 0);
        return Buffer.concat([prefix, body]);
      };

      let nextStream = 0;
      let nextConnId = 0;
      const conn1Streams = new Map<number, Buffer[]>();
      const conn2Streams = new Map<number, Buffer[]>();
      const inboundQueue: Uint8Array[] = [];
      let inboundStreamOpened = false;
      let conn1Gone = false;
      let replacementBackpressureActive = false;
      let replacementBudget = mode === 'zero-bytes' ? 0 : 48;
      let replacementAcceptedOnConn1 = 0;
      let replacementAttemptedOnConn1 = false;

      const engine: NativeEnginePort = {
        async command<T>(command: Record<string, unknown>) {
          if (command.op === 'identity') {
            return {
              deviceId: host.deviceId,
              transportKey: host.transportKey,
              udpPort: null,
              features: ['binary-io'],
            } as T;
          }
          if (command.op === 'openStream') return ++nextStream as T;
          if (command.op === 'write') {
            const buf = Buffer.from(command.data as string, 'base64url');
            const target = command.id === 1 ? conn1Streams : conn2Streams;
            const streamId = command.stream as number;
            const list = target.get(streamId) ?? [];
            list.push(buf);
            target.set(streamId, list);
            return buf.length as T;
          }
          if (command.op === 'connect') return ++nextConnId as T;
          return undefined as T;
        },
        async io(input: Uint8Array) {
          const headerLen = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
          const decoded = JSON.parse(Buffer.from(input.subarray(4, 4 + headerLen)).toString('utf8')) as {
            writes?: Array<[number, number, number]>;
            poll?: boolean;
          };
          const inputPayload = input.subarray(4 + headerLen);
          const writes = decoded.writes ?? [];
          let offset = 0;
          const written: number[] = [];
          const shortStreams = new Set<string>();
          for (const [connId, streamId, len] of writes) {
            const slice = inputPayload.subarray(offset, offset + len);
            offset += len;
            const streamKey = `${connId}:${streamId}`;
            if (shortStreams.has(streamKey)) {
              written.push(0);
              continue;
            }
            if (connId === 1 && conn1Gone) {
              written.push(-1);
              continue;
            }
            if (connId === 1 && replacementBackpressureActive) {
              const text = Buffer.from(slice).toString('utf8');
              if (text.includes('REMOTE_TERMINAL_DISABLED') || replacementAttemptedOnConn1) {
                replacementAttemptedOnConn1 = true;
                const take = Math.min(len, replacementBudget);
                replacementBudget -= take;
                replacementAcceptedOnConn1 += take;
                if (take > 0) {
                  const list = conn1Streams.get(streamId) ?? [];
                  list.push(Buffer.from(slice.subarray(0, take)));
                  conn1Streams.set(streamId, list);
                }
                if (take < len) shortStreams.add(streamKey);
                written.push(take);
                continue;
              }
            }
            const target = connId === 1 ? conn1Streams : conn2Streams;
            const list = target.get(streamId) ?? [];
            list.push(Buffer.from(slice));
            target.set(streamId, list);
            written.push(len);
          }

          const pollChunks: Uint8Array[] = [];
          const connections: Array<Record<string, unknown>> = [];
          if (decoded.poll) {
            if (nextConnId >= 1 && !conn1Gone) {
              const events: Array<{ kind: 'open'; stream: number }> = [];
              const data: Array<{ stream: number; len: number }> = [];
              if (inboundQueue.length > 0) {
                const combined = Buffer.concat(inboundQueue.splice(0));
                const chunk = inboundStreamOpened ? combined : Buffer.concat([Buffer.of(0x44), combined]);
                if (!inboundStreamOpened) {
                  inboundStreamOpened = true;
                  events.push({ kind: 'open', stream: 300 });
                }
                pollChunks.push(chunk);
                data.push({ stream: 300, len: chunk.length });
              }
              connections.push({
                id: 1, established: true, dead: false, closedByPeer: false, unacked: false,
                remoteKey: phone.transportKey, path: { link: 0 }, events, data,
                rttUs: 0, sent: 0, received: 0, rotations: 0,
              });
            }
            if (nextConnId >= 2) {
              connections.push({
                id: 2, established: true, dead: false, closedByPeer: false, unacked: false,
                remoteKey: phone.transportKey, path: { link: 0 }, events: [], data: [],
                rttUs: 0, sent: 0, received: 0, rotations: 0,
              });
            }
          }
          return encodeBinaryIo(
            { ok: true, value: { written, poll: decoded.poll ? { packets: [], connections } : null } },
            pollChunks,
          );
        },
        kick() {},
        async destroy() {},
      };

      let transport!: NativeTransport;
      const client = new DeviceLinkClient({
        getWsUrl: () => 'wss://agent-net.local',
        getToken: async () => 'tok',
        getHello: () => ({
          deviceId: host.deviceId,
          deviceName: 'Host',
          platform: 'darwin',
          appVersion: '1.0.0',
          remoteControlEnabled: true,
          busy: false,
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        }),
        createWebSocket: async () => AgentNetSocket.openWithBindings({
          userId: bootstrap.ownerCertificate.subject,
          client: {
            base: 'https://relay.example.test',
            rootPublicKey: bootstrap.rootPublicKey,
            certificate: bootstrap.ownerCertificate,
            identity: host,
            connect: async () => uplink,
          },
          bindings: {
            verifyCertificate,
            createTransport: async (opts) => {
              transport = await NativeTransport.create(engine, opts, [], true);
              return transport;
            },
          },
        }),
      });

      const unwire = wireInboundDispatch(client as never);
      let resolveInFlightRead: ((value: unknown) => void) | null = null;
      state.remoteTerminal!.handleInvoke.mockImplementation(async (_src, req) => {
        if ((req as { op: string }).op === 'read') {
          return new Promise((resolve) => { resolveInFlightRead = resolve; });
        }
        return { ok: true };
      });

      try {
        client.start();
        await vi.advanceTimersByTimeAsync(60);
        expect(nextConnId).toBe(1);

        inboundQueue.push(frameEnvelope({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: 'link-nonrel-1',
          dst: host.deviceId,
          payload: {
            controllerName: 'LegacyPhone',
            protocolVersion: 1,
            appVersion: '1.0.0',
            capabilities: [],
          },
        }));
        transport.wake();
        await vi.advanceTimersByTimeAsync(40);

        const reqId = `req-dt-presan-${mode}`;
        inboundQueue.push(frameEnvelope({
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: reqId,
          dst: host.deviceId,
          payload: {
            channel: DL_REMOTE_TERMINAL_CHANNEL,
            args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
          },
        }));
        transport.wake();
        await vi.advanceTimersByTimeAsync(40);
        expect(resolveInFlightRead).not.toBeNull();

        state.settings.remoteTerminalEnabled = false;
        invalidateRemoteTerminalAuthorization();
        replacementBackpressureActive = true;

        resolveInFlightRead!({
          version: 1,
          sessionId: 'term_12345678',
          generation: 'g1',
          chunks: [{ seq: 1, data: 'DESKTOP_INFLIGHT_SECRET_ZERO_LEAK' }],
          cursor: 1,
          hasMore: false,
          resetRequired: false,
          truncated: false,
          droppedBytes: 0,
          exit: null,
        });
        await vi.advanceTimersByTimeAsync(40);

        expect(replacementAttemptedOnConn1).toBe(true);
        expect(replacementAcceptedOnConn1).toBe(mode === 'zero-bytes' ? 0 : 48);

        conn1Gone = true;
        transport.wake();
        await vi.advanceTimersByTimeAsync(80);
        expect(nextConnId).toBe(2);

        const conn1Raw = Buffer.concat([...conn1Streams.values()].flat()).toString('utf8');
        expect(conn1Raw).not.toContain('DESKTOP_INFLIGHT_SECRET_ZERO_LEAK');

        const conn2Frames = parseDataFrames(conn2Streams);
        expect(JSON.stringify(conn2Frames)).not.toContain('DESKTOP_INFLIGHT_SECRET_ZERO_LEAK');
        const disabledReplies = conn2Frames.filter(
          (f) => f.kind === 'invoke-result' && f.id === reqId
            && JSON.stringify(f.payload).includes('REMOTE_TERMINAL_DISABLED'),
        );
        expect(disabledReplies).toHaveLength(1);
      } finally {
        unwire();
        client.stop();
        await transport?.close();
        vi.useRealTimers();
      }
    },
  );

  it('refuses remote-terminal open/read via dispatchDaemonBusinessInvoke in remote daemon mode', async () => {
    state.settings.remoteControlEnabled = true;
    state.settings.remoteTerminalEnabled = true;
    state.remoteTerminal!.handleInvoke.mockResolvedValue({
      version: 1,
      sessionId: 'term_12345678',
      generation: 'g1',
      chunks: [{ seq: 1, data: 'DAEMON_TERMINAL_SECRET_OUTPUT' }],
      cursor: 1,
      hasMore: false,
      resetRequired: false,
      truncated: false,
      droppedBytes: 0,
      exit: null,
    });

    const openErr = await dispatchDaemonBusinessInvoke('phone', DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'open' }])
      .then(() => null, (err: unknown) => err);
    const readErr = await dispatchDaemonBusinessInvoke('phone', DL_REMOTE_TERMINAL_CHANNEL, [{
      op: 'read',
      sessionId: 'term_12345678',
      cursor: 0,
    }]).then(() => null, (err: unknown) => err);

    expect(openErr).toBeInstanceOf(Error);
    expect((openErr as Error).message).toContain('[REMOTE_TERMINAL_UNAVAILABLE]');
    expect((openErr as Error).message).not.toContain('DAEMON_TERMINAL_SECRET_OUTPUT');

    expect(readErr).toBeInstanceOf(Error);
    expect((readErr as Error).message).toContain('[REMOTE_TERMINAL_UNAVAILABLE]');
    expect((readErr as Error).message).not.toContain('DAEMON_TERMINAL_SECRET_OUTPUT');

    expect(state.remoteTerminal!.handleInvoke).not.toHaveBeenCalled();
  });

  it('rejects link-open with toggle-off immediately when remote control is disabled locally instead of letting the caller time out', async () => {
    vi.useFakeTimers();
    const sentFrames: Array<{ kind: string; dst?: string; payload?: unknown }> = [];
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const emit = (event: string, ...args: any[]) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    };
    const fakeWs = {
      readyState: 1,
      bufferedAmount: 0,
      send: (raw: string) => {
        sentFrames.push(JSON.parse(raw));
      },
      close: () => {
        fakeWs.readyState = 3;
      },
      on: (event: string, fn: (...args: any[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      removeAllListeners: () => listeners.clear(),
    };
    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok',
      getHello: () => ({
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: false,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: () => {
        setTimeout(() => {
          emit('open');
          emit('message', JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: { serverProtocolVersion: PROTOCOL_VERSION, userId: 'u1', deviceId: 'host-off', serverTime: Date.now() },
          }));
        }, 0);
        return fakeWs;
      },
    });
    const unwire = wireInboundDispatch(client as never);
    try {
      state.settings.remoteControlEnabled = false;
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.getStatus()).toBe('online');

      const sendOpen = (id: string, src = 'controller-disabled-test') => emit('message', JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src,
        dst: 'host-off',
        payload: { controllerName: 'Ctrl', protocolVersion: 1, appVersion: '1.0.0', capabilities: [] },
      }));

      sendOpen('open-1');
      await vi.advanceTimersByTimeAsync(1);
      const closeFrames = (dst = 'controller-disabled-test') => sentFrames.filter((f) => f.kind === 'link-close' && f.dst === dst);
      expect(closeFrames()).toHaveLength(1);
      expect(closeFrames()[0]?.payload).toEqual({ reason: 'toggle-off' });

      sendOpen('open-2');
      await vi.advanceTimersByTimeAsync(1);
      expect(closeFrames()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(5_000);
      sendOpen('open-3');
      await vi.advanceTimersByTimeAsync(1);
      expect(closeFrames()).toHaveLength(2);

      const outboundOpen = client.openLink('workstation-b', {
        controllerName: 'Laptop A',
        protocolVersion: 1,
        appVersion: '1.0.0',
      });
      await vi.advanceTimersByTimeAsync(1);
      const outOpenFrame = sentFrames.find((f) => f.kind === 'link-open' && f.dst === 'workstation-b') as { id?: string } | undefined;
      expect(outOpenFrame?.id).toBeTruthy();
      emit('message', JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: outOpenFrame!.id,
        src: 'workstation-b',
        dst: 'host-off',
        payload: { appVersion: '1.0.0', allowlistHash: 'hash' },
      }));
      await expect(outboundOpen).resolves.toMatchObject({ appVersion: '1.0.0' });
      expect(client.hasActiveOutboundLink('workstation-b')).toBe(true);

      sendOpen('open-from-b', 'workstation-b');
      await vi.advanceTimersByTimeAsync(1);
      expect(closeFrames('workstation-b')).toHaveLength(0);
      expect(client.hasActiveOutboundLink('workstation-b')).toBe(true);
    } finally {
      state.settings.remoteControlEnabled = true;
      unwire();
      client.stop();
      vi.useRealTimers();
    }
  });

  it('aborts scheduled link-accept retry across connection epoch change so reliable offers are never silently downgraded', async () => {
    vi.useFakeTimers();
    const sentFrames: Array<{ kind: string; id?: string; dst?: string; payload?: unknown }> = [];
    let currentListeners = new Map<string, Array<(...args: any[]) => void>>();
    const emit = (event: string, ...args: any[]) => {
      for (const fn of [...(currentListeners.get(event) ?? [])]) fn(...args);
    };
    const makeFakeWs = () => {
      currentListeners = new Map<string, Array<(...args: any[]) => void>>();
      const ws = {
        readyState: 1,
        bufferedAmount: 0,
        send: (raw: string) => {
          sentFrames.push(JSON.parse(raw));
        },
        close: () => {
          ws.readyState = 3;
        },
        on: (event: string, fn: (...args: any[]) => void) => {
          const list = currentListeners.get(event) ?? [];
          list.push(fn);
          currentListeners.set(event, list);
        },
        removeAllListeners: () => currentListeners.clear(),
      };
      return ws;
    };
    const client = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok',
      getHello: () => ({
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      timing: { reconnectBaseMs: 50, reconnectMaxMs: 50 },
      createWebSocket: () => {
        const ws = makeFakeWs();
        setTimeout(() => {
          emit('open');
          emit('message', JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: { serverProtocolVersion: PROTOCOL_VERSION, userId: 'u1', deviceId: 'host-retry', serverTime: Date.now() },
          }));
        }, 0);
        return ws;
      },
    });
    const unwire = wireInboundDispatch(client as never);
    try {
      state.settings.remoteControlEnabled = true;
      client.start();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.getStatus()).toBe('online');
      const epoch1 = client.getConnectionEpoch();

      const originalSendAccept = client.sendLinkAccept.bind(client);
      let failFirst = true;
      vi.spyOn(client, 'sendLinkAccept').mockImplementation((dst, requestId, payload) => {
        if (failFirst) {
          failFirst = false;
          throw new Error('transient write failure');
        }
        return originalSendAccept(dst, requestId, payload);
      });

      emit('message', JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-retry-1',
        src: 'controller-retry-test',
        dst: 'host-retry',
        payload: {
          controllerName: 'Ctrl',
          protocolVersion: 1,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      }));
      await vi.advanceTimersByTimeAsync(1);
      const acceptFrames = () => sentFrames.filter((f) => f.kind === 'link-accept' && f.dst === 'controller-retry-test' && f.id === 'open-retry-1');
      expect(acceptFrames()).toHaveLength(0);

      emit('close', 1006, 'dropped');
      await vi.advanceTimersByTimeAsync(100);
      expect(client.getStatus()).toBe('online');
      expect(client.getConnectionEpoch()).toBeGreaterThan(epoch1);

      await vi.advanceTimersByTimeAsync(4_000);
      expect(acceptFrames()).toHaveLength(0);
    } finally {
      unwire();
      client.stop();
      vi.useRealTimers();
    }
  });
});
