/**
 * 测试价值
 * - 生产入口与可观察结果：经真实 createRemoteDesktopThumbnailHandler、encodeThumbnailImage 与
 *   createInboundDispatch 入口，验证缩略帧分辨率/字节上限、未开启/锁屏/防窥遮罩/缺权限零像素泄露、
 *   抓帧中途锁屏 TOCTOU 零像素泄露，以及共享任务访客与供应商分享受邀者均被严格拒绝。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/remote-desktop-thumbnail-wall.md 与
 *   同账号隔离红线（严禁向共享访客与供应商分享受邀者开放）。
 * - 现有覆盖缺口：新增宿主缩略图通道处理器与 dispatch 同账号门禁，既有 remote-desktop 单测未覆盖。
 * - 最小失败输入：4K 源图编码超 80 KiB、locked/privacy-covered/disabled 时触发 captureDisplay、
 *   抓帧完成前切锁屏仍返回 dataBase64、sharedTaskPeer 或 providerShareGuestPeer 调用缩略图通道放行。
 * - tier：unit（纯进程内依赖注入，无真实 Electron 窗口或网络）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkClient,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
  REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT,
  REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  encodeReliableFrames,
  isTransportSkipPayload,
  parseTransportPayload,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type Envelope,
  type WsLike,
} from '@cindy/device-link';
import { createInboundDispatch, type InboundDispatchPorts } from '../../device-link/dispatch';
import {
  authorizeRemoteDesktopThumbnailSend,
  createRemoteDesktopThumbnailHandler,
  encodeThumbnailImage,
  type ThumbnailImageLike,
} from '../thumbnail';
import {
  getLocalPrivacyScreenEpoch,
  isLocalPrivacyScreenActive,
  resetLocalPrivacyScreenPresenceForTests,
  setLocalPrivacyScreenActive,
} from '../privacyScreenPresence';

function fakeImage(width: number, height: number, bytesPerPixel = 0.2): ThumbnailImageLike {
  const make = (w: number, h: number): ThumbnailImageLike => ({
    isEmpty: () => w <= 0 || h <= 0,
    getSize: () => ({ width: w, height: h }),
    resize: (opts) => {
      const nextW = opts.width ?? Math.max(1, Math.round((w * (opts.height ?? h)) / h));
      const nextH = opts.height ?? Math.max(1, Math.round((h * nextW) / w));
      return make(nextW, nextH);
    },
    toJPEG: (quality) => {
      const size = Math.max(16, Math.round(w * h * bytesPerPixel * (quality / 60)));
      return Buffer.alloc(size, 0xaa);
    },
  });
  return make(width, height);
}

describe('encodeThumbnailImage', () => {
  it('downscales oversized 4K captures to <=640x480 and <=80 KiB', () => {
    const encoded = encodeThumbnailImage(fakeImage(3840, 2160, 0.8), 640);
    expect(encoded).not.toBeNull();
    expect(encoded!.width).toBeLessThanOrEqual(REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH);
    expect(encoded!.height).toBeLessThanOrEqual(REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT);
    expect(encoded!.bytes).toBeLessThanOrEqual(REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES);
    expect(Buffer.from(encoded!.dataBase64, 'base64').byteLength).toBe(encoded!.bytes);
  });
});

describe('createRemoteDesktopThumbnailHandler', () => {
  it('leaks zero pixels and never calls captureDisplay when disabled, locked, privacy-covered, or missing permission', async () => {
    const cases: Array<{
      name: string;
      remoteDesktopEnabled: boolean;
      privacyCovered: boolean;
      lockState: 'locked' | 'unlocked';
      permission: 'granted' | 'missing';
      expectedStatus: string;
    }> = [
      {
        name: 'remote desktop disabled',
        remoteDesktopEnabled: false,
        privacyCovered: false,
        lockState: 'unlocked',
        permission: 'granted',
        expectedStatus: 'disabled',
      },
      {
        name: 'privacy screen active',
        remoteDesktopEnabled: true,
        privacyCovered: true,
        lockState: 'unlocked',
        permission: 'granted',
        expectedStatus: 'privacy-covered',
      },
      {
        name: 'screen locked',
        remoteDesktopEnabled: true,
        privacyCovered: false,
        lockState: 'locked',
        permission: 'granted',
        expectedStatus: 'locked',
      },
      {
        name: 'screen recording permission missing',
        remoteDesktopEnabled: true,
        privacyCovered: false,
        lockState: 'unlocked',
        permission: 'missing',
        expectedStatus: 'permission-required',
      },
    ];

    for (const item of cases) {
      const captureDisplay = vi.fn(async () => ({
        image: fakeImage(640, 360, 0.05),
        displayId: '1',
        displayCount: 1,
      }));
      const handler = createRemoteDesktopThumbnailHandler({
        readSettings: () => ({
          remoteControlEnabled: true,
          remoteDesktopEnabled: item.remoteDesktopEnabled,
          revokedControllers: [],
        }),
        isPrivacyCovered: () => item.privacyCovered,
        readLockState: async () => item.lockState,
        readScreenPermission: async () => item.permission,
        readAttention: () => ({ pendingHandoffCount: 1, activeHandoffPassword: true }),
        captureDisplay,
        now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
      });

      const reply = await handler('peer-same-account', { version: 1, maxWidth: 640 });
      expect(reply.status, item.name).toBe(item.expectedStatus);
      expect('dataBase64' in reply, item.name).toBe(false);
      expect(captureDisplay, item.name).not.toHaveBeenCalled();
      expect(reply.attention).toEqual({ pendingHandoffCount: 1, activeHandoffPassword: true });
    }
  });

  it('discards captured pixels if the host locks or raises privacy cover mid-capture (TOCTOU)', async () => {
    let locked = false;
    const handler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => (locked ? 'locked' : 'unlocked'),
      readScreenPermission: async () => 'granted',
      captureDisplay: async () => {
        locked = true;
        return { image: fakeImage(640, 360, 0.05), displayId: '1', displayCount: 1 };
      },
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });

    const reply = await handler('peer-same-account', { version: 1 });
    expect(reply.status).toBe('locked');
    expect('dataBase64' in reply).toBe(false);
  });

  it('coalesces concurrent captures and returns bounded ok thumbnails for authorized same-account peers', async () => {
    let releaseCapture!: () => void;
    let markStarted!: () => void;
    const captureStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const captureDisplay = vi.fn(async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releaseCapture = resolve;
      });
      return { image: fakeImage(1920, 1080, 0.05), displayId: 'main', displayCount: 2 };
    });
    const handler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['revoked-peer'],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => 'granted',
      captureDisplay,
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });

    await expect(handler('revoked-peer', { version: 1 })).rejects.toThrow('DESKTOP_UNAVAILABLE');

    const p1 = handler('peer-a', { version: 1, maxWidth: 640 });
    const p2 = handler('peer-b', { version: 1, maxWidth: 640 });
    await captureStarted;
    expect(captureDisplay).toHaveBeenCalledTimes(1);
    releaseCapture();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(captureDisplay).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe('ok');
    expect(r2).toEqual(r1);
    if (r1.status === 'ok') {
      expect(r1.width).toBeLessThanOrEqual(640);
      expect(r1.height).toBeLessThanOrEqual(480);
      expect(Buffer.from(r1.dataBase64, 'base64').byteLength).toBeLessThanOrEqual(
        REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
      );
    }
  });

  it('fails closed with zero pixels when lock state or screen permission is unknown, or permission/sensitive-handoff changes mid-capture', async () => {
    // 1) Unknown lock state pre-capture -> unavailable, never captures.
    const captureOnUnknownLock = vi.fn(async () => ({
      image: fakeImage(640, 360, 0.05),
      displayId: '1',
      displayCount: 1,
    }));
    const unknownLockHandler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => 'unavailable',
      readScreenPermission: async () => 'granted',
      captureDisplay: captureOnUnknownLock,
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const unknownLockRes = await unknownLockHandler('peer-1', { version: 1 });
    expect(unknownLockRes.status).toBe('unavailable');
    expect('dataBase64' in unknownLockRes).toBe(false);
    expect(captureOnUnknownLock).not.toHaveBeenCalled();

    // 2) Active password handoff pre-capture -> sensitive-handoff, zero pixels.
    const captureOnSensitive = vi.fn(async () => ({
      image: fakeImage(640, 360, 0.05),
      displayId: '1',
      displayCount: 1,
    }));
    const sensitiveHandler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => 'granted',
      readAttention: () => ({
        pendingHandoffCount: 1,
        pendingInteractionCount: 2,
        activeHandoffPassword: true,
      }),
      captureDisplay: captureOnSensitive,
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const sensitiveRes = await sensitiveHandler('peer-1', { version: 1 });
    expect(sensitiveRes.status).toBe('sensitive-handoff');
    expect('dataBase64' in sensitiveRes).toBe(false);
    expect(sensitiveRes.attention).toEqual({
      pendingHandoffCount: 1,
      pendingInteractionCount: 2,
      activeHandoffPassword: true,
    });
    expect(captureOnSensitive).not.toHaveBeenCalled();

    // 3) Mid-capture permission revocation & mid-capture sensitive handoff both discard pixels.
    let permission: 'granted' | 'missing' = 'granted';
    let sensitiveNow = false;
    const midCaptureHandler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => permission,
      readAttention: () => ({
        pendingHandoffCount: sensitiveNow ? 1 : 0,
        pendingInteractionCount: 1,
        activeHandoffPassword: sensitiveNow,
      }),
      captureDisplay: async (displayId) => {
        if (displayId === 'revoke-perm') permission = 'missing';
        if (displayId === 'enter-sensitive') sensitiveNow = true;
        return { image: fakeImage(640, 360, 0.05) };
      },
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });

    const permRevokedRes = await midCaptureHandler('peer-1', {
      version: 1,
      displayId: 'revoke-perm',
    });
    expect(permRevokedRes.status).toBe('permission-required');
    expect('dataBase64' in permRevokedRes).toBe(false);

    permission = 'granted';
    const sensitiveMidRes = await midCaptureHandler('peer-1', {
      version: 1,
      displayId: 'enter-sensitive',
    });
    expect(sensitiveMidRes.status).toBe('sensitive-handoff');
    expect('dataBase64' in sensitiveMidRes).toBe(false);
  });

  it('discards captured pixels when privacy cover, sensitive handoff, peer revocation, or lease epoch changes during the final async probe', async () => {
    // 1) Privacy cover flips on while awaiting the final readScreenPermission() probe after capture.
    let privacyCovered = false;
    let captureDone = false;
    const privacyDuringFinalProbe = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => privacyCovered,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => {
        if (captureDone) privacyCovered = true;
        return 'granted';
      },
      captureDisplay: async () => {
        captureDone = true;
        return { image: fakeImage(640, 360, 0.05), displayId: '1', displayCount: 1 };
      },
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const res1 = await privacyDuringFinalProbe('peer-1', { version: 1 });
    expect(res1.status).toBe('privacy-covered');
    expect('dataBase64' in res1).toBe(false);

    // 2) Sensitive password handoff activates while awaiting the final readLockState() probe after capture.
    let sensitiveActive = false;
    let captureDone2 = false;
    const sensitiveDuringFinalProbe = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => {
        if (captureDone2) sensitiveActive = true;
        return 'unlocked';
      },
      readScreenPermission: async () => 'granted',
      readAttention: () => ({
        pendingHandoffCount: sensitiveActive ? 1 : 0,
        pendingInteractionCount: 0,
        activeHandoffPassword: sensitiveActive,
      }),
      captureDisplay: async () => {
        captureDone2 = true;
        return { image: fakeImage(640, 360, 0.05), displayId: '1', displayCount: 1 };
      },
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const res2 = await sensitiveDuringFinalProbe('peer-1', { version: 1 });
    expect(res2.status).toBe('sensitive-handoff');
    expect('dataBase64' in res2).toBe(false);

    // 3) Session/capture epoch changes while awaiting the final probe -> discards frame with unavailable.
    let epoch = 'desktop:1:0';
    let captureDone3 = false;
    const epochChangedHandler = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => {
        if (captureDone3) epoch = 'desktop:2:0';
        return 'granted';
      },
      readCaptureEpoch: () => epoch,
      captureDisplay: async () => {
        captureDone3 = true;
        return { image: fakeImage(640, 360, 0.05), captureEpoch: 'desktop:1:0' };
      },
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const res3 = await epochChangedHandler('peer-1', {
      version: 1,
      displayId: 'display-1',
    });
    expect(res3.status).toBe('unavailable');
    expect('dataBase64' in res3).toBe(false);

    // 4) Privacy/away cover turns ON and back OFF completely inside await captureDisplay():
    // instantaneous isPrivacyCovered() is false before & after, yet monotonic cover epoch
    // advanced so the frame is discarded with zero pixels.
    resetLocalPrivacyScreenPresenceForTests();
    const coverOwner = {};
    try {
      const toggleInsideCaptureHandler = createRemoteDesktopThumbnailHandler({
        readSettings: () => ({
          remoteControlEnabled: true,
          remoteDesktopEnabled: true,
          revokedControllers: [],
        }),
        isPrivacyCovered: () => isLocalPrivacyScreenActive(),
        readLockState: async () => 'unlocked',
        readScreenPermission: async () => 'granted',
        readCaptureEpoch: () => `desktop:0:0:${getLocalPrivacyScreenEpoch()}`,
        captureDisplay: async () => {
          const originEpoch = `desktop:0:0:${getLocalPrivacyScreenEpoch()}`;
          // Cover turns on AND turns back off while native capture is in flight.
          setLocalPrivacyScreenActive(coverOwner, true);
          setLocalPrivacyScreenActive(coverOwner, false);
          expect(isLocalPrivacyScreenActive()).toBe(false);
          return {
            image: fakeImage(640, 360, 0.05),
            displayId: 'display-1',
            displayCount: 1,
            captureEpoch: originEpoch,
          };
        },
        now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
      });
      const res4 = await toggleInsideCaptureHandler('peer-1', {
        version: 1,
        displayId: 'display-1',
      });
      expect(res4.status).toBe('unavailable');
      expect('dataBase64' in res4).toBe(false);
      expect(getLocalPrivacyScreenEpoch()).toBe(2);
    } finally {
      resetLocalPrivacyScreenPresenceForTests();
    }
  });
});

describe('dispatch same-account gate for thumbnail channel', () => {
  it('blocks shared-task guests and provider-share invitees while allowing same-account peers', async () => {
    const requestRemoteDesktopThumbnail = vi.fn(async () => ({
      version: 1 as const,
      status: 'disabled' as const,
      capturedAt: '2026-12-03T10:00:00.000Z',
    }));

    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        keepAwake: false,
        revokedControllers: [],
      }),
      noteControllerAccessAllowed: vi.fn(),
      noteControllerAccessDenied: vi.fn(),
      syncRemoteControlAccessGeneration: vi.fn(),
      dispatchLocalInvoke: vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: vi.fn(),
      projectRemoteSessionResult: (_ch: string, _args: unknown, value: unknown) => value,
      projectRemoteBotPush: (_ch: string, payload: unknown) => payload,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      MAX_SHARED_TASK_TOPICS: 32,
      refreshSharedTaskPeer: vi.fn(),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      readTelegramRemoteStatus: vi.fn(async () => ({ online: false })),
      setTelegramRemoteOnline: vi.fn(async () => ({ online: false })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        setBroadcastTapListener: vi.fn(),
        tapBroadcast: vi.fn(),
        isTapActive: () => false,
      },
      RECOVERY_CHECKPOINT_MARKER: '__checkpoint__',
      sanitizeBotAuthorizationMetaForRemote: (m: unknown) => m,
      projectInteractionDismissedForRemote: (p: unknown) => p,
      projectInteractionRequestForRemote: (p: unknown) => p,
      remoteWorkingDirRejectionToIpcError: () => new Error('denied'),
      executeTaskTags: vi.fn(async () => ({ ok: false })),
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestRemoteDesktopThumbnail,
    } as unknown as InboundDispatchPorts);

    const sharedGuest = sharedTaskGuestPeer('task-1', 'guest-1', 'guest-dev');
    const providerGuest = providerShareGuestPeer('share-1', 'member-1', 'guest-dev');

    const sharedResult = await dispatch.runInvoke(sharedGuest, {
      channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
      args: [{ version: 1 }],
    });
    expect(sharedResult.ok).toBe(false);

    const providerResult = await dispatch.runInvoke(providerGuest, {
      channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
      args: [{ version: 1 }],
    });
    expect(providerResult.ok).toBe(false);
    expect(requestRemoteDesktopThumbnail).not.toHaveBeenCalled();

    const sameAccountResult = await dispatch.runInvoke('own-laptop-1', {
      channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
      args: [{ version: 1 }],
    });
    expect(sameAccountResult).toEqual({
      ok: true,
      result: {
        version: 1,
        status: 'disabled',
        capturedAt: '2026-12-03T10:00:00.000Z',
      },
    });
    expect(requestRemoteDesktopThumbnail).toHaveBeenCalledTimes(1);
  });

  it('never caches or replays thumbnail pixel frames across transport backpressure or duplicate requestId retries', async () => {
    let locked = false;
    const hostThumbnail = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => false,
      readLockState: async () => (locked ? 'locked' : 'unlocked'),
      readScreenPermission: async () => 'granted',
      captureDisplay: async () => ({
        image: fakeImage(640, 360, 0.05),
        displayId: '1',
        displayCount: 1,
      }),
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });
    const requestRemoteDesktopThumbnail = vi.fn((peer: string, value: unknown) =>
      hostThumbnail(peer, value),
    );

    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        keepAwake: false,
        revokedControllers: [],
      }),
      noteControllerAccessAllowed: vi.fn(),
      noteControllerAccessDenied: vi.fn(),
      syncRemoteControlAccessGeneration: vi.fn(),
      dispatchLocalInvoke: vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: vi.fn(),
      projectRemoteSessionResult: (_ch: string, _args: unknown, value: unknown) => value,
      projectRemoteBotPush: (_ch: string, payload: unknown) => payload,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      MAX_SHARED_TASK_TOPICS: 32,
      refreshSharedTaskPeer: vi.fn(),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      readTelegramRemoteStatus: vi.fn(async () => ({ online: false })),
      setTelegramRemoteOnline: vi.fn(async () => ({ online: false })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        setBroadcastTapListener: vi.fn(),
        tapBroadcast: vi.fn(),
        isTapActive: () => false,
      },
      RECOVERY_CHECKPOINT_MARKER: '__checkpoint__',
      sanitizeBotAuthorizationMetaForRemote: (m: unknown) => m,
      projectInteractionDismissedForRemote: (p: unknown) => p,
      projectInteractionRequestForRemote: (p: unknown) => p,
      remoteWorkingDirRejectionToIpcError: () => new Error('denied'),
      executeTaskTags: vi.fn(async () => ({ ok: false })),
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestRemoteDesktopThumbnail,
    } as unknown as InboundDispatchPorts);

    let onFrame!: (env: any) => void;
    let simulateBackpressure = true;
    const delivered: Array<{ dst: string; requestId: string; payload: any }> = [];
    const client = {
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: () => () => {},
      onFrame: (cb: (env: any) => void) => {
        onFrame = cb;
        return () => {};
      },
      isConnected: () => true,
      canSendToPeer: () => true,
      hasPeerRoute: () => true,
      sendLinkOpenAck: vi.fn(),
      sendLinkClose: vi.fn(),
      sendInvokeResult: vi.fn((dst: string, requestId: string, payload: any) => {
        if (simulateBackpressure) {
          const err = new Error('backpressure') as Error & { code?: string };
          err.code = 'BACKPRESSURE';
          throw err;
        }
        delivered.push({ dst, requestId, payload });
      }),
    };

    const flushAsync = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await dispatch.drainInboundExecutions();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    const unwire = dispatch.wireInboundDispatch(client as never);
    try {
      // Establish peer link first so inbound invoke is accepted.
      onFrame({ kind: 'link-open', src: 'own-laptop-1', id: 'lo-1', payload: { protocolVersion: 1 } });
      await flushAsync();

      // Attempt 1: host is unlocked -> captures ok+pixels, but transport throws BACKPRESSURE.
      // Pixel response must NOT enter outbox or dedup cache.
      onFrame({
        kind: 'invoke',
        src: 'own-laptop-1',
        id: 'req-thumb-1',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
      });
      await flushAsync();
      expect(requestRemoteDesktopThumbnail).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveLength(0);

      // Host now locks and backpressure clears. Flushing the outbox must NOT replay the old pixels.
      locked = true;
      simulateBackpressure = false;
      dispatch.flushRemoteInvokeResultOutboxOnReconnect();
      await flushAsync();
      expect(delivered).toHaveLength(0);

      // Attempt 2: controller retries the EXACT SAME requestId after host locked.
      // Must re-invoke host gate (not serve dedup cache) and return locked with ZERO pixels.
      onFrame({
        kind: 'invoke',
        src: 'own-laptop-1',
        id: 'req-thumb-1',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
      });
      await flushAsync();
      expect(requestRemoteDesktopThumbnail).toHaveBeenCalledTimes(2);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.payload).toMatchObject({
        ok: true,
        result: { version: 1, status: 'locked' },
      });
      expect('dataBase64' in (delivered[0]?.payload?.result ?? {})).toBe(false);
    } finally {
      unwire();
    }
  });

  it('wires transport-layer authorizeSend and ephemeral policy into real DeviceLinkClient reliable queues for thumbnail pixels', async () => {
    vi.useFakeTimers();
    let privacyCovered = false;
    let captureEpoch: string | null = 'desktop:0:0:0';

    const hostThumbnail = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => privacyCovered,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => 'granted',
      readCaptureEpoch: () => captureEpoch,
      captureDisplay: async () => ({
        image: fakeImage(640, 360, 0.05),
        displayId: '1',
        displayCount: 1,
        captureEpoch: captureEpoch ?? undefined,
      }),
      now: () => Date.UTC(2026, 11, 3, 10, 0, 0),
    });

    // Unregistered `ok` pixel objects fail closed; non-`ok` metadata passes.
    expect(authorizeRemoteDesktopThumbnailSend({ status: 'ok', dataBase64: 'forged' })).toBe(false);
    expect(authorizeRemoteDesktopThumbnailSend({ status: 'locked' })).toBe(true);

    const sent: Envelope[] = [];
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const ws: WsLike = {
      bufferedAmount: 0,
      send(data: string) {
        sent.push(JSON.parse(data) as Envelope);
      },
      close() {},
      terminate() {},
      on(event: string, cb: (...args: never[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(cb as (...args: unknown[]) => void);
        handlers.set(event, list);
      },
    };
    const emit = (event: string, ...args: unknown[]) => {
      for (const cb of handlers.get(event) ?? []) cb(...args);
    };
    const pushInbound = (env: Envelope) => {
      emit('message', { toString: () => JSON.stringify(env) });
    };

    const hostClient = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.invalid',
      getToken: async () => 'test-token',
      getHello: () => ({
        deviceName: 'Host Mac',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => ws,
      timing: {
        pingIntervalMs: 600_000,
        transportRetryIntervalMs: 1_000,
        transportMaxRetryAttempts: 4,
      },
    });

    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        keepAwake: false,
        revokedControllers: [],
      }),
      noteControllerAccessAllowed: vi.fn(),
      noteControllerAccessDenied: vi.fn(),
      syncRemoteControlAccessGeneration: vi.fn(),
      dispatchLocalInvoke: vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: vi.fn(),
      projectRemoteSessionResult: (_ch: string, _args: unknown, value: unknown) => value,
      projectRemoteBotPush: (_ch: string, payload: unknown) => payload,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      MAX_SHARED_TASK_TOPICS: 32,
      refreshSharedTaskPeer: vi.fn(),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      readTelegramRemoteStatus: vi.fn(async () => ({ online: false })),
      setTelegramRemoteOnline: vi.fn(async () => ({ online: false })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        setBroadcastTapListener: vi.fn(),
        tapBroadcast: vi.fn(),
        isTapActive: () => false,
      },
      RECOVERY_CHECKPOINT_MARKER: '__checkpoint__',
      sanitizeBotAuthorizationMetaForRemote: (m: unknown) => m,
      projectInteractionDismissedForRemote: (p: unknown) => p,
      projectInteractionRequestForRemote: (p: unknown) => p,
      remoteWorkingDirRejectionToIpcError: () => new Error('denied'),
      executeTaskTags: vi.fn(async () => ({ ok: false })),
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestRemoteDesktopThumbnail: (peer: string, value: unknown) => hostThumbnail(peer, value),
    } as unknown as InboundDispatchPorts);

    const unwire = dispatch.wireInboundDispatch(hostClient as never);
    try {
      hostClient.start();
      await vi.advanceTimersByTimeAsync(0);
      emit('open');
      pushInbound({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        payload: {
          serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: 'host-mac-1',
          userId: 'u1',
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      // Establish reliable link from own-laptop-1.
      pushInbound({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'lo-real-1',
        src: 'own-laptop-1',
        dst: 'host-mac-1',
        payload: {
          protocolVersion: 1,
          controllerName: 'ctrl',
          appVersion: '1.0.0',
          capabilities: [
            DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
            DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          ],
          transportStreamId: 'ctrl-stream-1',
          transportBaseSeq: 1,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const acceptEnv = sent.find((e) => e.kind === 'link-accept' && e.id === 'lo-real-1');
      expect(acceptEnv).toBeDefined();
      const acceptPayload = acceptEnv!.payload as { transportStreamId?: string; transportBaseSeq?: number };
      pushInbound({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'own-laptop-1',
        dst: 'host-mac-1',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: {
            streamId: acceptPayload.transportStreamId,
            ackSeq: (acceptPayload.transportBaseSeq ?? 1) - 1,
            linkRequestId: 'lo-real-1',
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      sent.length = 0;

      // Live invoke over the reliable stream: pixel reply leaves the wire once; controller drops it (no ACK).
      for (const frame of encodeReliableFrames(
        {
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: 'req-live-pixel-1',
          src: 'own-laptop-1',
          dst: 'host-mac-1',
          payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
        },
        'ctrl-stream-1',
        1,
      )) {
        pushInbound(frame);
      }
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await dispatch.drainInboundExecutions();
      for (let i = 0; i < 8; i++) await Promise.resolve();

      const firstSent = sent.filter((e) => e.kind === 'invoke-result' && e.id === 'req-live-pixel-1');
      expect(firstSent).toHaveLength(1);
      expect(JSON.stringify(firstSent[0])).toContain('dataBase64');

      // Flip privacy cover ON and advance capture epoch before retry fires.
      privacyCovered = true;
      captureEpoch = 'desktop:0:0:1';
      sent.length = 0;
      await vi.advanceTimersByTimeAsync(1_500);

      // Reliable queue MUST NOT retransmit pixel frames — only payload-free transport-skip.
      expect(sent.some((e) => JSON.stringify(e).includes('dataBase64'))).toBe(false);
      expect(
        sent.some((e) => {
          if (e.kind !== 'invoke-result' || e.id !== 'req-live-pixel-1') return false;
          const t = parseTransportPayload(e.payload);
          return t !== null && isTransportSkipPayload(JSON.parse(t.data));
        }),
      ).toBe(true);
    } finally {
      unwire();
      hostClient.stop();
      vi.useRealTimers();
    }
  });
});
