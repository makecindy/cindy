import { afterEach, describe, expect, it, vi } from 'vitest';
import { BufferedAsrProvider, type AsrEvent, type AsrProvider, type AudioTrace } from '@cindy/voice-input-core';
import { ApiError } from '@/api/client';

const prewarmMobileRealtimeAudio = vi.fn();
const createProvider = vi.fn();
const readHistory = vi.fn(async (_deviceId: string, _synced?: readonly string[]) => [] as string[]);

vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  prewarmMobileRealtimeAudio: (...args: unknown[]) => prewarmMobileRealtimeAudio(...args),
}));
vi.mock('@/session/mobileRealtimeAsrProvider', () => ({
  createMobileAsrProvider: (...args: unknown[]) => createProvider(...args),
}));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({
  getMobileVoiceInputHistoryForHost: (deviceId: string, synced?: readonly string[]) => readHistory(deviceId, synced),
}));
const createCindyCredential = vi.fn();
vi.mock('@/session/mobileCindyVoiceSession', () => ({
  CINDY_MANAGED_REFINER_PROVIDER: 'auto',
  createMobileCindyVoiceCredential: (...args: unknown[]) => createCindyCredential(...args),
  MobileCindyVoiceRunContext: class {
    createAsrConnection = vi.fn();
    createRefinerTarget = vi.fn();
    warmRefiner = vi.fn();
  },
}));

import {
  __testing,
  discardPendingPrewarm,
  prewarmMobileVoiceStart,
  takePrewarmedMobileVoiceAsr,
} from '@/session/mobileVoicePrewarm';

class FakeProvider implements AsrProvider {
  startCalls = 0;
  stopCalls = 0;
  private release: (() => void) | null = null;
  private fail: ((error: Error) => void) | null = null;

  async start(): Promise<void> {
    this.startCalls += 1;
    await new Promise<void>((resolve, reject) => {
      this.release = resolve;
      this.fail = reject;
    });
  }

  resolveStart(): void {
    this.release?.();
  }

  failStart(error: Error): void {
    this.fail?.(error);
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
  }

  appendAudio(_chunk: ArrayBuffer, _trace?: AudioTrace): void {}

  async flushAudio(): Promise<void> {}

  rotateSession?: () => Promise<void>;

  private callback: (event: AsrEvent) => void = () => {};

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }

  emit(event: AsrEvent): void {
    this.callback(event);
  }
}

const CREDENTIAL = { hostDeviceId: 'host-a', settings: { playInteractionSound: true } } as never;

const AUTH = {
  getAccessToken: async () => 'token',
  refreshAccessToken: async () => 'token',
  apiFetch: async () => ({} as never),
};

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('mobileVoicePrewarm', () => {
  afterEach(() => {
    __testing.reset();
    vi.clearAllMocks();
  });

  it('tracks the selected cloud engine through both wrappers', async () => {
    const provider = Object.assign(new FakeProvider(), { activeProviderKind: 'first' });
    const asr = new BufferedAsrProvider(__testing.withPrewarmedStart(provider, Promise.resolve()));
    await asr.start();
    expect(asr.activeProviderKind).toBe('first');
    provider.activeProviderKind = 'second';
    expect(asr.activeProviderKind).toBe('second');
    await asr.stop();
  });

  it('stops a claimed speculative handshake directly on cancellation', async () => {
    const provider = new FakeProvider();
    provider.stop = vi.fn(async () => provider.failStart(new Error('stopped')));
    const asr = new BufferedAsrProvider(__testing.withPrewarmedStart(provider, provider.start()));
    const started = asr.start().catch(() => undefined);
    await asr.stop();
    expect(provider.stop).toHaveBeenCalledOnce();
    await started;
    expect(provider.startCalls).toBe(1);
  });

  it('does not create a provider after a pending claim was discarded', async () => {
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(new FakeProvider());
    prewarmMobileVoiceStart('device-1', AUTH);
    const claim = takePrewarmedMobileVoiceAsr('device-1');
    discardPendingPrewarm();
    expect(await claim).toBeNull();
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('starts the ASR connect at prewarm and hands the in-flight connection to the claiming run', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    expect(prewarmMobileRealtimeAudio).toHaveBeenCalledTimes(1);
    await settle();
    expect(provider.startCalls).toBe(1);

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    expect(claimed?.credential).toBe(CREDENTIAL);
    expect(__testing.hasPending()).toBe(false);

    let started = false;
    const startPromise = claimed!.asr.start().then(() => {
      started = true;
    });
    await settle();
    expect(provider.startCalls).toBe(1);
    expect(started).toBe(false);
    provider.resolveStart();
    await startPromise;
    expect(provider.startCalls).toBe(1);

    void claimed!.asr.start();
    expect(provider.startCalls).toBe(2);
  });

  it('feeds recent voice history into a prewarmed ASR connection', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);
    readHistory.mockResolvedValueOnce(['刚才提到 Mivo Canvas']);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    expect(createProvider.mock.calls[0]?.[1]?.recognitionHints?.recentContext)
      .toEqual(['刚才提到 Mivo Canvas']);
    discardPendingPrewarm();
    provider.resolveStart();
  });

  it('does not hand a prewarmed connection to a different device', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    expect(takePrewarmedMobileVoiceAsr('device-2')).toBeNull();
    expect(__testing.hasPending()).toBe(true);
  });

  it('discard immediately propagates cancellation to an in-flight speculative connection', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    discardPendingPrewarm();
    await settle();
    expect(provider.stopCalls).toBe(1);

    provider.resolveStart();
    await settle();
    expect(provider.stopCalls).toBe(1);
  });

  it('repeated pressIn for the same device reuses the pending prewarm instead of reconnecting', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    expect(createProvider).toHaveBeenCalledTimes(1);
    expect(provider.startCalls).toBe(1);
  });

  it('retries with a fresh connection when the speculative connect failed', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    provider.failStart(new Error('blip'));
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const startPromise = claimed!.asr.start();
    await settle();
    expect(provider.startCalls).toBe(2);
    provider.resolveStart();
    await expect(startPromise).resolves.toBeUndefined();
  });

  it('surfaces an account rate limit from the speculative connect without retrying', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    const limited = new ApiError('RATE_LIMITED', 429, 'Too many requests');
    provider.failStart(limited);
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    await expect(claimed!.asr.start()).rejects.toBe(limited);
    expect(provider.startCalls).toBe(1);
  });

  it('surfaces a WebSocket 429 handshake failure from the speculative connect without retrying', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    const ws429 = new Error('Received bad response code from server: 429.');
    provider.failStart(ws429);
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    await expect(claimed!.asr.start()).rejects.toBe(ws429);
    expect(provider.startCalls).toBe(1);
  });

  it('reconnects when the transport dropped after the speculative connect succeeded', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    provider.resolveStart();
    await settle();
    provider.emit({ type: 'disconnected', at: Date.now() });

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const startPromise = claimed!.asr.start();
    await settle();
    expect(provider.startCalls).toBe(2);
    provider.resolveStart();
    await expect(startPromise).resolves.toBeUndefined();
  });

  it('falls back to null when the managed credential cannot be built', async () => {
    createCindyCredential.mockImplementation(() => {
      throw new Error('当前区域未配置 Cindy 语音服务。');
    });

    prewarmMobileVoiceStart('device-1', AUTH);
    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    expect(claimed).toBeNull();
  });

  it('managed prewarm uses the cindy credential and exposes a voiceContext', async () => {
    const provider = new FakeProvider();
    const managedCredential = {
      hostDeviceId: 'host-managed',
      refiner: { provider: 'auto' },
      settings: { language: 'zh-CN', playInteractionSound: true },
    } as never;
    createCindyCredential.mockReturnValue(managedCredential);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    const claimed = await takePrewarmedMobileVoiceAsr('device-1');

    expect(createCindyCredential).toHaveBeenCalledWith('device-1');
    expect(claimed?.credential).toBe(managedCredential);
    expect(claimed?.voiceContext).toBeDefined();
    expect(createProvider.mock.calls[0][1]).toHaveProperty('connectionProvider');
  });

  it('without auth there is nothing to prewarm (managed-only voice input)', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1');
    const claimed = await takePrewarmedMobileVoiceAsr('device-1');

    expect(claimed).toBeNull();
    expect(createCindyCredential).not.toHaveBeenCalled();
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('forwards rotateSession dynamically through withPrewarmedStart when supported by the inner provider', async () => {
    const provider = new FakeProvider();
    const rotate = vi.fn(async () => undefined);
    const wrapped = __testing.withPrewarmedStart(provider, Promise.resolve());

    expect(wrapped.rotateSession).toBeUndefined();
    provider.rotateSession = rotate;
    expect(typeof wrapped.rotateSession).toBe('function');
    await wrapped.rotateSession?.();
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it('replays a parked connected event once on claim so asrConnectedMs is recorded', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();
    provider.emit({ type: 'connected', at: 1234 });
    provider.resolveStart();
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const seen: Array<{ type: string; at?: number }> = [];
    claimed!.asr.onEvent((event) => seen.push(event));
    await claimed!.asr.start();
    expect(seen).toEqual([{ type: 'connected', at: 1234 }]);
  });

  it('does not duplicate connected when the consumer attaches before prewarm finishes connecting', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const seen: Array<{ type: string; at?: number }> = [];
    claimed!.asr.onEvent((event) => seen.push(event));
    const starting = claimed!.asr.start();
    provider.emit({ type: 'connected', at: 5678 });
    provider.resolveStart();
    await starting;
    expect(seen).toEqual([{ type: 'connected', at: 5678 }]);
  });

  it('does not run a second connect round when an in-flight prewarm fails after claim', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const starting = claimed!.asr.start();
    await settle();
    expect(provider.startCalls).toBe(1);

    const failure = new Error('all candidates timed out');
    provider.failStart(failure);
    await expect(starting).rejects.toBe(failure);
    expect(provider.startCalls).toBe(1);
  });

  it('does not restart the inner provider when stopped while prewarm is in flight', async () => {
    const provider = new FakeProvider();
    createCindyCredential.mockReturnValue(CREDENTIAL);
    createProvider.mockReturnValue(provider);

    prewarmMobileVoiceStart('device-1', AUTH);
    await settle();

    const claimed = await takePrewarmedMobileVoiceAsr('device-1');
    const starting = claimed!.asr.start();
    await claimed!.asr.stop();
    provider.failStart(new Error('stopped'));
    await expect(starting).rejects.toThrow('stopped');
    expect(provider.startCalls).toBe(1);
  });

  it('does not duplicate connected when a multi-listener provider emits after consumer attaches', async () => {
    const callbacks: Array<(event: AsrEvent) => void> = [];
    let release!: () => void;
    const provider: AsrProvider = {
      start: () => new Promise<void>((resolve) => {
        release = () => {
          callbacks.forEach((cb) => cb({ type: 'connected', at: 9012 }));
          resolve();
        };
      }),
      stop: async () => undefined,
      appendAudio: () => undefined,
      flushAudio: async () => undefined,
      onEvent: (cb) => { callbacks.push(cb); },
    };
    const startPromise = provider.start();
    const wrapped = __testing.withPrewarmedStart(provider, startPromise);
    const seen: AsrEvent[] = [];
    wrapped.onEvent((event) => seen.push(event));
    const starting = wrapped.start();
    release();
    await starting;
    expect(seen).toEqual([{ type: 'connected', at: 9012 }]);
  });
});
