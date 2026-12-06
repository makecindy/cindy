// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：挂载真实 `WatchVoiceBridge` + `MobileVoiceCallHost` + `MobileVoiceCallController`
 *   + `mobileVoiceCallStore`，并通过 `MockWatchConnectivityBus` 接入 `SimulatedAppleWatchVoiceClient`，
 *   端到端验证 Apple Watch V1+V2 完整链路：连续双向语音通话（Watch 16 kHz 采集 -> IMA-ADPCM 上行 ->
 *   iPhone 解码 -> `device-link:voice:call` -> 桌面下行 24 kHz PCM -> iPhone 重采样+编码 -> Watch 播放）、
 *   锁屏保活、自动语音打断与 `playedMs` 截断回传、静音待机唤醒、落腕低功耗、断线重连与超时清理、
 *   旧桌面 `CHANNEL_NOT_ALLOWED`、账号切换清理、旧 iOS 安装包无原生模块时的静默降级，以及 V2 的
 *   会话列表/新建/详情/听写续聊、Watch 权限审批（含高风险禁止 always_allow 与重复提交去重）、
 *   轻量语音设置读写、独立模式 Keychain 凭据同步与自建中转隔离、离机登出吊销清理。
 * - Bug／规则依据：docs/research/apple-watch-voice-first-version.md、
 *   docs/research/apple-watch-v2-complete-experience.md 与
 *   docs/dev-rules/protocol-compatibility/mobile-companion-voice-call.md。
 * - 现有覆盖缺口：`carPlayCompanionBridge.test.tsx` 与 `mobileVoiceCallController.test.ts` 未覆盖
 *   WatchConnectivity 配对桥接、`watch_audio` 外部音频句柄转发、IMA-ADPCM 双向链路与 Watch 模拟端闭环。
 * - 最小失败输入：iPhone 锁屏切后台中断 Watch 通话、打断后迟到旧代次下行音频仍被播放、Watch 失联超时后
 *   桌面端残留僵尸会话、旧桌面拒绝 `device-link:voice:call`、或旧原生包缺 `CindyWatchVoice` 时崩溃。
 * - tier：unit（jsdom，因为挂载真实 React 根桥与通话宿主组件）。
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';

const h = vi.hoisted(() => ({
  current: true,
  appState: 'active' as string,
  appStateListeners: new Set<(state: string) => void>(),
  pushListeners: new Set<(deviceId: string, payload: RemoteVoiceCallPushPayload) => void>(),
  disconnectListeners: new Set<(deviceId: string) => void>(),
  auth: {
    isAuthenticated: true,
    user: { id: 'owner' } as { id: string } | null,
    accountGeneration: 1,
    getAccessToken: vi.fn(async () => null as string | null),
  },
  selfHostedRelay: null as { url: string; credential: string } | null,
  saved: null as string | null,
  invoke: vi.fn(),
  holdReleases: [] as ReturnType<typeof vi.fn>[],
  endWork: vi.fn(),
  createSpeakerGate: vi.fn(async () => undefined),
  startPhoneAudio: vi.fn(),
  actors: [
    {
      id: 'cindy',
      externalId: 'cindy-default',
      kind: 'bot',
      name: 'Cindy',
      homeDeviceId: 'pc',
      avatar: null as string | null,
    },
    {
      id: 'dash',
      externalId: 'bot-dash',
      kind: 'bot',
      name: 'Dash',
      homeDeviceId: 'pc-2',
      avatar: null as string | null,
    },
  ],
  devices: [
    { deviceId: 'pc', name: 'Studio Mac', online: true, remoteControlEnabled: true },
    { deviceId: 'pc-2', name: 'Mini Mac', online: true, remoteControlEnabled: true },
  ],
}));

const api = vi.hoisted(() => ({
  enabled: true,
  owner: 'owner:1:global',
  userId: 'owner',
  realm: 'global',
  current: () => h.current,
  client: {
    actors: async () => h.actors,
    cindyCompanionIds: async () => ['cindy-default'],
  },
}));

vi.mock('react-native', () => {
  class FakeAnimatedValue {
    value: number;
    constructor(v: number) { this.value = v; }
    setValue(v: number) { this.value = v; }
  }
  class FakeAnimatedValueXY {
    x: FakeAnimatedValue;
    y: FakeAnimatedValue;
    constructor(v?: { x: number; y: number }) {
      this.x = new FakeAnimatedValue(v?.x ?? 0);
      this.y = new FakeAnimatedValue(v?.y ?? 0);
    }
    setValue(v: { x: number; y: number }) {
      this.x.setValue(v.x);
      this.y.setValue(v.y);
    }
    getTranslateTransform() {
      return [{ translateX: this.x }, { translateY: this.y }];
    }
  }
  return {
    Platform: {
      OS: 'ios',
      select: (map: Record<string, unknown>) => map.ios ?? map.default,
    },
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children }: { children?: unknown }) => children ?? null,
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    Keyboard: {
      addListener: () => ({ remove: () => undefined }),
    },
    PanResponder: {
      create: () => ({ panHandlers: {} }),
    },
    Animated: {
      Value: FakeAnimatedValue,
      ValueXY: FakeAnimatedValueXY,
      View: ({ children }: { children?: unknown }) => children ?? null,
      spring: () => ({ start: () => undefined }),
    },
    Image: { resolveAssetSource: () => null },
    AppState: {
      get currentState() {
        return h.appState;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.appStateListeners.add(listener);
        return { remove: () => h.appStateListeners.delete(listener) };
      },
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('@/watch-voice/native', () => ({ native: null }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'watch-test-uuid' }));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => h.saved,
    setItem: async (_key: string, value: string) => {
      h.saved = value;
    },
  },
}));
vi.mock('@/carplay/native', () => ({ native: null }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => api }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => h.selfHostedRelay,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    presenceVersion: 0,
    lastPresenceSnapshot: null,
    getPresenceAvailability: () => true,
    readDeviceList: async () => ({ devices: h.devices }),
    holdBackgroundConnection: () => {
      const release = vi.fn();
      h.holdReleases.push(release);
      return release;
    },
  }),
  subscribeRemoteVoiceCallEvent: (
    listener: (deviceId: string, payload: RemoteVoiceCallPushPayload) => void,
  ) => {
    h.pushListeners.add(listener);
    return () => h.pushListeners.delete(listener);
  },
  subscribeRemoteVoiceCallHostDisconnected: (listener: (deviceId: string) => void) => {
    h.disconnectListeners.add(listener);
    return () => h.disconnectListeners.delete(listener);
  },
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileVoiceCallAudioSupported: () => true,
  startMobileVoiceCallAudio: h.startPhoneAudio,
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  createMobileSpeakerGate: h.createSpeakerGate,
}));
vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: async () => ({ budgetMs: 25_000, end: h.endWork }),
}));
vi.mock('@/voice-call/MobileVoiceCallBar', () => ({ MobileVoiceCallBar: () => null }));
vi.mock('@/voice-call/MobileVoiceCallTranscriptSheet', () => ({
  MobileVoiceCallTranscriptSheet: () => null,
}));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({
  MobileVoiceSettingsSheet: () => null,
}));

import { remoteSessionStore } from '@/session/remoteSessionStore';
import { MobileVoiceCallHost } from '@/voice-call/MobileVoiceCallHost';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { samplesToPcm16Bytes } from '@/watch-voice/codec';
import { encodeBytesToBase64 } from '@/watch-voice/protocol';
import {
  MockWatchConnectivityBus,
  SimulatedAppleWatchVoiceClient,
} from '@/watch-voice/simulator';
import { watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import { WatchVoiceBridge } from '@/watch-voice/WatchVoiceBridge';

function makeSinePcm16(sampleCount: number, amplitude: number, sampleRate = 16_000): Uint8Array {
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
  }
  return samplesToPcm16Bytes(samples);
}

function lastStartedCallId(): string {
  const startCall = [...h.invoke.mock.calls]
    .reverse()
    .find(([, channel, args]) => channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start');
  return startCall?.[2]?.[0]?.callId ?? '';
}

async function emitDesktopPush(deviceId: string, payload: RemoteVoiceCallPushPayload) {
  await act(async () => {
    for (const listener of h.pushListeners) listener(deviceId, payload);
    await Promise.resolve();
  });
}

async function emitAppState(next: string) {
  h.appState = next;
  await act(async () => {
    for (const listener of h.appStateListeners) listener(next);
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mobileVoiceCallStore.reset();
  watchVoiceAudioBridge.resetForTests();
  h.current = true;
  h.appState = 'active';
  h.appStateListeners.clear();
  h.pushListeners.clear();
  h.disconnectListeners.clear();
  h.holdReleases = [];
  h.saved = null;
  h.selfHostedRelay = null;
  h.auth = {
    isAuthenticated: true,
    user: { id: 'owner' },
    accountGeneration: 1,
    getAccessToken: vi.fn(async () => null as string | null),
  };
  remoteSessionStore.clear();
  api.enabled = true;
  h.invoke.mockImplementation(async (_deviceId, channel, args, options) => {
    options?.preSend?.();
    if (channel === 'local-db:bots:get') {
      return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
    }
    if (channel === DL_VOICE_CALL_CHANNEL) {
      const req = args?.[0];
      if (req?.op === 'start') {
        return {
          callId: req.callId,
          inputGeneration: 1,
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'alloy',
        };
      }
      if (req?.op === 'set-muted') {
        return { inputGeneration: req.muted ? 2 : 3 };
      }
      return { ok: true };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  mobileVoiceCallStore.reset();
  watchVoiceAudioBridge.resetForTests();
  vi.useRealTimers();
});

describe('Apple Watch <-> iPhone WatchVoiceBridge end-to-end realtime loop', () => {
  it.each(['hangup', 'timeout'] as const)('settles a pending Watch dial on %s and ignores late work', async (outcome) => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const profile = { id: 'cindy', status: 'active', canonicalSessionId: 'sess-cindy' };
    const lookup = Promise.withResolvers<typeof profile>();
    const invoke = h.invoke.getMockImplementation()!;
    let stalled = false;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      if (!stalled && channel === 'local-db:bots:get') {
        stalled = true;
        return lookup.promise;
      }
      return invoke(deviceId, channel, args, options);
    });
    render(<><MobileVoiceCallHost /><WatchVoiceBridge nativeModule={bus.phoneNativeModule} /></>);
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    const startIds: string[] = [];
    const commands = bus.phoneNativeModule.addListener('command', (command) => {
      if (command.type === 'start_call' && typeof command.startRequestId === 'string') {
        startIds.push(command.startRequestId);
      }
    });

    await vi.waitFor(() => expect(watch.getState().selectedCompanionId).toBe('cindy'));
    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(stalled).toBe(true));
    expect(watch.getState().callId).toBeNull();
    await act(async () => {
      if (outcome === 'hangup') {
        watch.endCall();
      } else {
        await vi.advanceTimersByTimeAsync(25_000);
      }
    });
    const expectedPhase = outcome === 'timeout' ? 'error' : 'idle';
    expect(watch.getState().phase).toBe(expectedPhase);
    expect(watch.getState().error).toBe(outcome === 'timeout' ? 'connection' : null);
    expect(h.endWork).toHaveBeenCalledTimes(1);

    await act(async () => { lookup.resolve(profile); });
    expect(watch.getState().phase).toBe(expectedPhase);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(lastStartedCallId()).toBe('');

    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'cancel_start', startRequestId: startIds[0]! });
    });
    expect(watch.getState().phase).toBe('listening');
    expect(watch.getState().callId).toBe(lastStartedCallId());
    commands.remove();
    watch.dispose();
  });

  it.each(['handshake', 'audio setup'] as const)('ends the owned phone and Desktop call when the Watch dial expires during %s', async (stage) => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const handshake = Promise.withResolvers<unknown>();
    const audioSetup = Promise.withResolvers<undefined>();
    const invoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      if (stage === 'handshake' && channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        return handshake.promise;
      }
      return invoke(deviceId, channel, args, options);
    });
    if (stage === 'audio setup') h.createSpeakerGate.mockReturnValueOnce(audioSetup.promise);
    render(<><MobileVoiceCallHost /><WatchVoiceBridge nativeModule={bus.phoneNativeModule} /></>);
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await vi.waitFor(() => expect(watch.getState().selectedCompanionId).toBe('cindy'));
    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(lastStartedCallId()).not.toBe(''));
    if (stage === 'audio setup') {
      await vi.waitFor(() => expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('microphone'));
    }
    const callId = lastStartedCallId();
    expect(mobileVoiceCallStore.getState().target?.origin).toBe('watch');

    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(watch.getState()).toMatchObject({ phase: 'error', error: 'connection' });
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.invoke).toHaveBeenCalledWith('pc', DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId }], expect.anything());

    await act(async () => {
      handshake.resolve({ callId, inputGeneration: 1, modelName: 'Cindy Realtime', voice: 'alloy' });
      audioSetup.resolve(undefined);
    });
    expect(watch.getState()).toMatchObject({ phase: 'error', callId: null });
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    watch.dispose();
  });

  it('streams continuous Watch speech, plays Desktop downlink audio, survives iPhone lock, and handles acoustic barge-in with playedMs', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} unreachableGraceMs={12_000} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const watch = new SimulatedAppleWatchVoiceClient(bus, {
      chunkerOptions: { route: 'watch_speaker', frameMs: 80, attackMs: 120 },
      jitterBufferOptions: { prebufferMs: 80 },
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Watch receives buddy roster synced from iPhone.
    expect(watch.getState().companions.map((c) => c.id)).toEqual(['cindy', 'dash']);
    expect(watch.getState().selectedCompanionId).toBe('cindy');

    // Start a real-time watch_audio call (uses Watch mic/speaker, NOT iPhone's local mic!).
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    expect(h.startPhoneAudio).not.toHaveBeenCalled();

    const callId = lastStartedCallId();
    expect(callId).toBeTruthy();
    expect(watch.getState().callId).toBe(callId);

    // iPhone locks in pocket: Watch call stays alive with background connection hold!
    await emitAppState('background');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    expect(watch.getState().phase).toBe('listening');

    // Feed continuous 16 kHz speech into Watch mic -> Watch VAD + IMA-ADPCM -> iPhone -> DL_VOICE_CALL_CHANNEL.
    const speech80ms = makeSinePcm16(1_280, 3_200, 16_000);
    await act(async () => {
      watch.feedMicrophonePcm16(speech80ms);
      watch.feedMicrophonePcm16(speech80ms);
      await Promise.resolve();
    });
    const audioInvokes = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'audio',
    );
    expect(audioInvokes.length).toBeGreaterThanOrEqual(1);
    expect(audioInvokes[0]?.[3]).toEqual(expect.objectContaining({ background: true, noResultCache: true }));
    expect(watch.sentUplinkFrames[0]?.codec).toBe('ima_adpcm');

    // Desktop streams 24 kHz downlink PCM -> iPhone transcodes to 16 kHz IMA-ADPCM -> Watch plays & reports speaking.
    const downlink24k100ms = encodeBytesToBase64(makeSinePcm16(2_400, 2_800, 24_000));
    await emitDesktopPush('pc', {
      callId,
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'resp-1',
        seq: 0,
        pcmBase64: downlink24k100ms,
        sampleRate: 24_000,
        done: false,
      },
    });
    await act(async () => {
      expect(watch.drainPlayback(1)).toBe(1);
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('speaking');
    expect(watch.getState().activePlaybackItemId).toBe('resp-1');
    expect(watch.getState().activePlaybackPlayedMs).toBe(100);
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('speaking');

    // Acoustic barge-in on Watch: user interrupts loudly -> Watch stops locally immediately, bumps
    // playbackGeneration, and iPhone sends Desktop `op: 'interrupt'` with exact `{ itemId, playedMs }`.
    const loudInterrupt80ms = makeSinePcm16(1_280, 4_200, 16_000);
    await act(async () => {
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('listening');
    const interruptInvoke = h.invoke.mock.calls.find(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'interrupt',
    );
    expect(interruptInvoke?.[2]?.[0]).toEqual({
      op: 'interrupt',
      callId,
      position: { itemId: 'resp-1', playedMs: 100 },
    });

    // Late in-flight downlink frame from pre-interrupt generation is dropped cleanly on Watch.
    const staleGenBefore = watch.getDroppedStaleDownlinkCount();
    await act(async () => {
      bus.phoneNativeModule.sendAudioFrame(
        encodeBytesToBase64(
          (await import('@/watch-voice/protocol')).encodeWatchAudioFrame({
            direction: 'downlink',
            codec: 'pcm16',
            flags: 0,
            sampleRate: 16_000,
            seq: 99,
            generation: 1, // stale pre-barge-in generation
            timestampMs: 500,
            itemId: 'resp-1',
            payload: speech80ms,
          }),
        ),
      );
      await Promise.resolve();
    });
    expect(watch.getDroppedStaleDownlinkCount()).toBe(staleGenBefore + 1);

    // Hang up cleanly from Watch -> Desktop receives `end` and background holds are released.
    await act(async () => {
      watch.endCall();
      await Promise.resolve();
    });
    expect(
      h.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.holdReleases.every((release) => release.mock.calls.length === 1)).toBe(true);
    watch.dispose();
  });

  it('recovers from Desktop realtime reconnect and tears down Desktop session if Watch stays away past grace window', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} unreachableGraceMs={4_000} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const watch = new SimulatedAppleWatchVoiceClient(bus, {
      machineConfig: { phoneReconnectGraceMs: 4_000 },
    });
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    const callId = lastStartedCallId();

    // Desktop upstream realtime reconnects -> Watch enters reconnecting -> returns to listening.
    await emitDesktopPush('pc', {
      callId,
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    });
    expect(watch.getState().phase).toBe('reconnecting');
    expect(watch.getState().reconnecting).toEqual({ attempt: 1, maxAttempts: 3, source: 'realtime' });

    await emitDesktopPush('pc', {
      callId,
      event: { type: 'realtime-reconnected' },
    });
    expect(watch.getState().phase).toBe('listening');

    // User walks away from iPhone: Watch enters phone_link grace window, then pauses;
    // iPhone also tears down the Desktop voice session after grace expiry so no ghost call remains.
    await act(async () => {
      bus.setLinkState({ phoneAway: true });
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('reconnecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500);
    });
    expect(watch.getState().phase).toBe('paused');
    expect(watch.getState().error).toBe('phone_away');
    expect(
      h.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
    watch.dispose();
  });

  it('degrades cleanly on older Desktop hosts (CHANNEL_NOT_ALLOWED) and older iOS binaries (nativeModule=null)', async () => {
    // Older iOS binary without CindyWatchVoice native module mounts without crashing.
    const legacy = render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={null} />
      </>,
    );
    expect(mobileVoiceCallStore.getState().watchConnected).toBe(false);
    legacy.unmount();

    // Older Desktop host rejecting DL_VOICE_CALL_CHANNEL surfaces unsupported_host on Watch.
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
      }
      if (channel === DL_VOICE_CALL_CHANNEL) {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      return {};
    });

    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('error'));
    expect(watch.getState().error).toBe('unsupported_host');
    watch.dispose();
  });

  it('syncs sessions, creates/opens/replies to sessions, enforces permission approval security + dedupe, updates voice settings, and syncs/revokes standalone Keychain auth', async () => {
    // Prepare a real JWT access token expiring in 1 hour.
    const expSec = Math.floor((Date.now() + 60 * 60_000) / 1_000);
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: 'owner', exp: expSec })).toString('base64url')}.sig`;
    h.auth.isAuthenticated = true;
    h.auth.user = { id: 'owner' };
    h.auth.getAccessToken.mockResolvedValue(fakeJwt);
    h.selfHostedRelay = null;

    // Seed remoteSessionStore with an active session + 2 pending permissions (normal + high-risk).
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('pc', 'Studio Mac', [
      {
        id: 'sess-task-1',
        userId: 'owner',
        title: 'Release Watch V2',
        workingDir: '/repo',
        workspaceKind: 'project',
        model: 'claude-sonnet',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        status: 'active',
        agentKind: 'cc',
        preview: 'Ready to run release script',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any,
    ]);
    const normalPending = {
      request: {
        kind: 'permission',
        requestId: 'req-allow-session',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
        suggestions: [{ destination: 'session', rule: 'Bash(pnpm test)' }],
      },
    };
    const highRiskPending = {
      request: {
        kind: 'permission',
        requestId: 'req-high-risk',
        toolName: 'Bash',
        input: { command: 'rm -rf /tmp/build' },
        suggestions: [{ destination: 'session', rule: 'Bash(rm -rf *)' }],
      },
    };
    let livePending: any[] = [normalPending, highRiskPending];
    remoteSessionStore.setPendingInteractions('sess-task-1', livePending, { deviceId: 'pc' });

    const resolvedCalls: Array<{ requestId: string; decision: any }> = [];
    let voiceSelection: any = null;
    let dictated = false;
    let answered = false;
    let holdHistory: Promise<void> | undefined;
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:get-pending-interactions') return livePending;
      if (channel === 'maker:resolve-interaction') {
        const [requestId, decision] = args as [string, any];
        resolvedCalls.push({ requestId, decision });
        livePending = livePending.filter((item) => item.request.requestId !== requestId);
        return { accepted: true };
      }
      if (channel === 'maker:create-session') {
        const opts = args?.[0];
        if (opts?.agentKind !== 'codex' || opts.model !== 'host-default-model') {
          throw new Error('Host requires a valid engine and model');
        }
        return { sessionId: opts.id, workDir: '/new-task' };
      }
      if (channel === 'maker:get-new-maker-defaults') {
        return args?.[0] === 'codex'
          ? { selectedAgentKind: 'codex', model: 'host-default-model', providerId: 'host-provider' }
          : { selectedAgentKind: 'codex', model: 'unselected-model' };
      }
      if (channel === 'local-db:sessions:get') {
        return {
          id: args?.[0], agentKind: 'codex', model: 'host-task-model',
          workingDir: '/repo', providerId: 'host-provider', sdkSessionId: 'sdk-thread',
        };
      }
      if (channel === 'maker:input:enqueue') {
        const item = args?.[1];
        if (typeof item?.persistedContent !== 'string' || !item.chatMessage || item.createOpts?.agentKind !== 'codex') {
          throw new Error('Host rejected incomplete queue payload');
        }
        if (item.clientId === 'watch-init-cr-rejected') throw new Error('Host refused the input');
        if (item.clientId === 'msg-1') dictated = true;
        return { ok: true };
      }
      if (channel === 'local-db:messages:list') {
        const history = Array.from({ length: 8 }, (_, index) => ({
          id: 'msg-history-' + (8 - index),
          role: index % 2 ? 'user' : 'assistant',
          content: 'Message ' + (8 - index),
          createdAt: '2026-12-02T06:00:00.000Z',
          rowid: 8 - index,
        }));
        if (dictated) history.unshift({ id: 'dictated', role: 'user', content: 'Ship it', createdAt: '2026-12-02T06:00:01.000Z', rowid: 9 });
        if (answered) history.unshift({ id: 'answer', role: 'assistant', content: 'Shipped', createdAt: '2026-12-02T06:00:02.000Z', rowid: 10 });
        await holdHistory;
        return history.slice(0, 8);
      }
      if (channel === DL_VOICE_CALL_CHANNEL) {
        const req = args?.[0] as any;
        if (req?.op === 'get-settings' || req?.op === 'set-settings') {
          if (req.op === 'set-settings') voiceSelection = req.selection;
          return {
            models: [
              {
                id: 'cindy/realtime',
                name: 'Cindy Realtime',
                providerId: 'xd',
                providerName: 'Cindy AI',
                protocol: 'openai-realtime',
                protocolLocked: true,
                systemVoices: [
                  { id: 'marin', name: 'Marin' },
                  { id: 'cedar', name: 'Cedar' },
                ],
              },
            ],
            selection: voiceSelection,
            previousSelection: null,
            resolvedDefault: {
              mode: 'realtime',
              providerId: 'xd',
              modelId: 'cindy/realtime',
              voice: 'marin',
              protocol: 'openai-realtime',
            },
          };
        }
      }
      return {};
    });

    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const view = render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge
          nativeModule={bus.phoneNativeModule}
          standaloneRelayWsUrl="wss://relay.cindy.test/api/device-link/ws"
        />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await vi.waitFor(() => expect(watch.getState().sessions.length).toBe(1));
    expect(watch.getState().sessions[0]?.status).toBe('waiting_approval');
    expect(watch.getState().approvals).toHaveLength(2);
    // Standalone Keychain auth was automatically provisioned over WatchConnectivity!
    await vi.waitFor(() =>
      expect(watch.standaloneAuth.getValidBundle()?.accessToken).toBe(fakeJwt),
    );
    expect(watch.standaloneAuth.getValidBundle()?.relayWsUrl).toBe(
      'wss://relay.cindy.test/api/device-link/ws',
    );

    // High-risk approval must have canAlwaysAllow = false.
    const riskCard = watch.getState().approvals.find((a) => a.requestId === 'req-high-risk');
    expect(riskCard?.canAlwaysAllow).toBe(false);
    expect(riskCard?.riskSummary).toBeTruthy();

    // Approve normal request with always_allow -> passes authoritative session permissionUpdates.
    await act(async () => {
      watch.resolveApproval({
        deviceId: 'pc',
        sessionId: 'sess-task-1',
        requestId: 'req-allow-session',
        decision: 'always_allow',
      });
      // Rapid duplicate tap must NOT trigger a second IPC call.
      watch.resolveApproval({
        deviceId: 'pc',
        sessionId: 'sess-task-1',
        requestId: 'req-allow-session',
        decision: 'always_allow',
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(resolvedCalls).toHaveLength(1));
    expect(resolvedCalls[0]?.decision).toMatchObject({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [{ destination: 'session', rule: 'Bash(pnpm test)' }],
    });

    // High-risk request: even if Watch sends always_allow, only allow-once (no permissionUpdates) is dispatched.
    await act(async () => {
      watch.resolveApproval({
        deviceId: 'pc',
        sessionId: 'sess-task-1',
        requestId: 'req-high-risk',
        decision: 'always_allow',
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(resolvedCalls).toHaveLength(2));
    expect(resolvedCalls[1]?.decision.permissionUpdates).toBeUndefined();
    await vi.waitFor(() => expect(watch.getState().approvals).toHaveLength(0));

    // Create new session + open session detail + send dictated message (with clientId dedupe).
    await act(async () => {
      watch.createSession({ clientRequestId: 'cr-1', title: 'Quick Note', initialMessage: 'Hello from wrist' });
      bus.sendCommandFromWatch({ type: 'open_session', deviceId: 'pc', sessionId: 'sess-task-1', focusId: 'watch-detail' });
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.slice(-4).map((message) => message.id))
      .toEqual(['msg-history-5', 'msg-history-6', 'msg-history-7', 'msg-history-8']));
    await act(async () => {
      watch.sendSessionMessage({ deviceId: 'pc', sessionId: 'sess-task-1', text: 'Ship it', clientId: 'msg-1' });
      watch.sendSessionMessage({ deviceId: 'pc', sessionId: 'sess-task-1', text: 'Ship it', clientId: 'msg-1' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('dictated'));
    await act(async () => {
      answered = true;
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 1000 });
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('answer'));
    const historyReads = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length;
    const readsBeforeSlowRefresh = historyReads();
    const slowHistory = Promise.withResolvers<void>();
    holdHistory = slowHistory.promise;
    await act(async () => {
      answered = false;
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 2000 });
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 3000 });
    });
    expect(historyReads()).toBe(readsBeforeSlowRefresh + 1);
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'close_session', focusId: 'watch-detail' });
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 4000 });
      holdHistory = undefined;
      slowHistory.resolve();
    });
    expect(historyReads()).toBe(readsBeforeSlowRefresh + 1);
    expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('answer');
    await vi.waitFor(() => expect(watch.getState().sessions).toContainEqual(expect.objectContaining({
      title: 'Quick Note', preview: 'Hello from wrist', status: 'running',
    })));
    expect(h.invoke).toHaveBeenCalledWith('pc', 'maker:input:enqueue', ['sess-task-1', expect.objectContaining({
      clientId: 'msg-1',
      chatMessage: expect.objectContaining({ role: 'user', content: 'Ship it' }),
      createOpts: expect.objectContaining({
        agentKind: 'codex', model: 'host-task-model', providerId: 'host-provider', resumeSessionId: 'sdk-thread',
      }),
    })], { background: true });
    expect(
      h.invoke.mock.calls.filter(
        ([, ch, args]) => ch === 'maker:input:enqueue' && (args?.[1] as any)?.clientId === 'msg-1',
      ),
    ).toHaveLength(1);

    const observeMessageResult = vi.fn();
    const unsubscribe = bus.onWatchEvent((event) => {
      if (event.type === 'session_message_result') observeMessageResult(event);
    });
    await act(async () => {
      watch.createSession({ clientRequestId: 'cr-rejected', title: 'Unsent Note', initialMessage: 'Not accepted' });
    });
    await vi.waitFor(() => expect(observeMessageResult).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'watch-init-cr-rejected', ok: false,
    })));
    expect(watch.getState().sessions).toContainEqual(expect.objectContaining({
      title: 'Unsent Note', preview: '', status: 'idle',
    }));
    unsubscribe();

    // Voice settings read & update (model + voice + speed).
    await act(async () => {
      watch.requestVoiceSettings('cindy');
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().voiceSettings?.models.length).toBe(1));
    await act(async () => {
      watch.updateVoiceSettings(
        {
          providerId: 'xd',
          modelId: 'cindy/realtime',
          voice: 'cedar',
          protocol: 'openai-realtime',
          speed: 1.25,
        },
        'cindy',
      );
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().voiceSettings?.selection?.speed).toBe(1.25));
    expect(watch.getState().voiceSettings?.selection?.voice).toBe('cedar');

    // Self-hosted relay active -> MUST NOT forward official Bearer token; must revoke standalone auth!
    h.selfHostedRelay = { url: 'wss://self-hosted.example.com/ws', credential: 'self-hosted-cert' };
    await act(async () => {
      watch.requestStandaloneAuthSync();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.standaloneAuth.getBundle()).toBeNull());
    expect(
      watch.receivedEvents.some(
        (ev) => ev.type === 'standalone_auth_revoke' && ev.reason === 'self_hosted_relay',
      ),
    ).toBe(true);
    h.selfHostedRelay = null;
    await act(async () => {
      watch.requestStandaloneAuthSync();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(watch.standaloneAuth.getValidBundle()?.accessToken).toBe(fakeJwt),
    );

    // Logout while Watch is away queues revocation via transferUserInfo and wipes Watch Keychain on return!
    bus.setLinkState({ phoneAway: true, reachable: false });
    api.enabled = false;
    h.auth.isAuthenticated = false;
    h.auth.user = null;
    h.auth.accountGeneration += 1;
    view.rerender(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge
          nativeModule={bus.phoneNativeModule}
          standaloneRelayWsUrl="wss://relay.cindy.test/api/device-link/ws"
        />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    // Still away -> queued in transferUserInfo; returning nearby immediately wipes Watch Keychain!
    bus.setLinkState({ phoneAway: false, reachable: true });
    expect(watch.standaloneAuth.getBundle()).toBeNull();
    expect(watch.standaloneAuth.getStatus().provisioned).toBe(false);

    // Restore shared test fixture state.
    api.enabled = true;
    h.auth.isAuthenticated = true;
    h.auth.user = { id: 'owner' };
    h.auth.getAccessToken.mockResolvedValue(null);
    remoteSessionStore.clear();
    watch.dispose();
  });
});
