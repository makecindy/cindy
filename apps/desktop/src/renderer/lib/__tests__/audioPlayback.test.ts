import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildRemoteMediaUrl, parseRemoteMediaUrl } from '../../../shared/remoteMediaUrl';
import { AUDIO_SLOW_MS, AUDIO_STALL_MS, createAudioPlayback } from '../audioPlayback';
import { MEDIA_FAILURE_PROBE_TIMEOUT_MS } from '../remoteMediaFailure';

const LOCAL = `cindy-media://blobs/${'a'.repeat(64)}.mp3`;
const REMOTE = buildRemoteMediaUrl({ kind: 'device', deviceId: 'device-fixture' }, LOCAL);

class FakeAudio extends EventTarget {
  requests: string[] = [];
  error: { code: number } | null = null;
  networkState = 0;
  readyState = 0;
  paused = true;
  ended = false;
  private time = 0;
  private url = '';
  private pending: ReturnType<typeof Promise.withResolvers<void>> | null = null;

  constructor(url: string) {
    super();
    this.src = url;
  }
  get src(): string {
    return this.url;
  }
  set src(url: string) {
    this.url = url;
    this.requests.push(url);
    this.error = null;
    this.readyState = 0;
    this.networkState = 2;
    this.time = 0;
    this.paused = true;
  }
  get currentTime(): number {
    return this.time;
  }
  set currentTime(value: number) {
    if (this.readyState === 0) throw new DOMException('no metadata', 'InvalidStateError');
    this.time = value;
  }
  loadMetadata(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('loadedmetadata'));
  }
  play(): Promise<void> {
    this.paused = false;
    this.pending = Promise.withResolvers<void>();
    this.dispatchEvent(new Event('play'));
    return this.pending.promise;
  }
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.pending?.reject(new DOMException('interrupted', 'AbortError'));
    this.dispatchEvent(new Event('pause'));
  }
  begin(): void {
    this.readyState = 4;
    this.pending?.resolve();
    this.dispatchEvent(new Event('playing'));
  }
  breakDown(code = 4): void {
    this.error = { code };
    this.networkState = 3;
    this.dispatchEvent(new Event('error'));
  }
  rejectPlay(): void {
    this.pending?.reject(new DOMException('unsupported', 'NotSupportedError'));
  }
}

const invoke = vi.fn();
const logToMain = vi.fn();

function setup(src: string, options?: { reportIdleErrors?: boolean }) {
  const audio = new FakeAudio(src);
  const playback = createAudioPlayback(audio as unknown as HTMLAudioElement, src, options);
  return { audio, playback, phase: () => playback.getSnapshot().phase };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke }, logToMain } });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  invoke.mockReset();
  logToMain.mockReset();
});

describe('audio playback feedback', () => {
  it('shows loading at once, says so when it is slow, and clears both when sound starts', () => {
    const { audio, playback } = setup(REMOTE);
    playback.toggle();
    expect(playback.getSnapshot()).toEqual({ phase: 'loading', slow: false, failure: null });
    vi.advanceTimersByTime(AUDIO_SLOW_MS);
    expect(playback.getSnapshot()).toEqual({ phase: 'loading', slow: true, failure: null });
    audio.begin();
    expect(playback.getSnapshot()).toEqual({ phase: 'playing', slow: false, failure: null });
  });

  it.each([
    ['[DEVICE_LINK_DEVICE_OFFLINE] offline', 'unreachable'],
    ['[DEVICE_LINK_NOT_CONNECTED] closed', 'unreachable'],
    ['[DEVICE_LINK_TIMEOUT] no answer', 'unreachable'],
    ['[INTERNAL] MEDIA_FETCH_FAILED: [MEDIA_SOURCE_MISSING] Media source is missing on this Host', 'missing'],
    ['[DEVICE_LINK_REMOTE_DISABLED] off', 'unknown'],
  ])('turns %s into the %s reason and leaves the player ready to try again', async (message, failure) => {
    invoke.mockRejectedValue(new Error(message));
    const { audio, playback } = setup(REMOTE);
    playback.toggle();
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    expect(playback.getSnapshot()).toEqual({ phase: 'failed', slow: false, failure });
    expect(audio.paused).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('treats a computer that never answers as unreachable', async () => {
    invoke.mockReturnValue(new Promise(() => undefined));
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(MEDIA_FAILURE_PROBE_TIMEOUT_MS - 1);
    expect(phase()).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    expect(playback.getSnapshot()).toMatchObject({ phase: 'failed', failure: 'unreachable' });
  });

  it('reads the file again on every retry and plays once it is back', async () => {
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    playback.retry();
    expect(phase()).toBe('loading');
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    expect(phase()).toBe('failed');
    playback.toggle();
    audio.begin();
    expect(phase()).toBe('playing');
    expect(new Set(audio.requests).size).toBe(3);
    expect(audio.requests.map((url) => parseRemoteMediaUrl(url)?.origUrl)).toEqual([LOCAL, LOCAL, LOCAL]);
  });

  it('continues from where the connection dropped', async () => {
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_NOT_CONNECTED] closed'));
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.begin();
    audio.currentTime = 42;
    audio.breakDown(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(phase()).toBe('failed');
    playback.retry();
    expect(phase()).toBe('loading');
    audio.loadMetadata();
    expect(audio.currentTime).toBe(42);
    audio.begin();
    expect(phase()).toBe('playing');
  });

  it('keeps the drop position when the first retry also fails before the file answers', async () => {
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.begin();
    audio.currentTime = 42;
    audio.breakDown(2);
    await vi.advanceTimersByTimeAsync(0);
    playback.retry();
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    expect(phase()).toBe('failed');
    playback.retry();
    audio.loadMetadata();
    expect(audio.currentTime).toBe(42);
  });

  it('shows the failure even though the browser pauses after a rejected play', async () => {
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    const { audio, playback } = setup(REMOTE);
    playback.toggle();
    audio.rejectPlay();
    await Promise.resolve();
    await Promise.resolve();
    audio.paused = true;
    audio.dispatchEvent(new Event('pause'));
    expect(playback.getSnapshot().phase).toBe('loading');
    await vi.advanceTimersByTimeAsync(0);
    expect(playback.getSnapshot()).toEqual({ phase: 'failed', slow: false, failure: 'unreachable' });
  });

  it('lets a second press cancel loading without a late failure message', async () => {
    const answer = Promise.withResolvers<never>();
    invoke.mockReturnValue(answer.promise);
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.breakDown();
    playback.toggle();
    expect(phase()).toBe('idle');
    answer.reject(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    await vi.advanceTimersByTimeAsync(AUDIO_SLOW_MS);
    expect(playback.getSnapshot()).toEqual({ phase: 'idle', slow: false, failure: null });
    expect(logToMain).not.toHaveBeenCalled();
  });

  it('plays a source set in the same click without loading it twice', () => {
    const { audio, playback, phase } = setup(REMOTE);
    audio.networkState = 3;
    playback.toggle();
    expect(audio.requests).toEqual([REMOTE]);
    audio.begin();
    expect(phase()).toBe('playing');
  });

  it('stays quiet when only preloading failed, then reads again on the first press', async () => {
    const { audio, playback, phase } = setup(REMOTE);
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    expect(phase()).toBe('idle');
    expect(invoke).not.toHaveBeenCalled();
    playback.toggle();
    expect(audio.requests).toHaveLength(2);
    expect(audio.requests[1]).not.toBe(REMOTE);
    audio.begin();
    expect(phase()).toBe('playing');
  });

  it('reports a preload failure where the native controls would only turn grey', () => {
    const { audio, playback } = setup(LOCAL, { reportIdleErrors: true });
    audio.breakDown();
    expect(playback.getSnapshot()).toEqual({ phase: 'failed', slow: false, failure: 'unknown' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('explains a failure on this computer without asking another one, and retries with a new address', async () => {
    const { audio, playback } = setup(LOCAL);
    playback.toggle();
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    expect(playback.getSnapshot()).toEqual({ phase: 'failed', slow: false, failure: 'unknown' });
    expect(invoke).not.toHaveBeenCalled();
    playback.retry();
    expect(audio.requests[1]).not.toBe(LOCAL);
    expect(audio.requests[1].startsWith(`${LOCAL}#`)).toBe(true);
  });

  it('ignores a brief stall and shows loading for a longer one', () => {
    const { audio, playback, phase } = setup(REMOTE);
    playback.toggle();
    audio.begin();
    audio.dispatchEvent(new Event('waiting'));
    vi.advanceTimersByTime(AUDIO_STALL_MS - 1);
    audio.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(AUDIO_STALL_MS);
    expect(phase()).toBe('playing');
    audio.dispatchEvent(new Event('waiting'));
    vi.advanceTimersByTime(AUDIO_STALL_MS);
    expect(phase()).toBe('loading');
  });

  it('logs one failure per attempt without the address or the device', async () => {
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    const { audio, playback } = setup(REMOTE);
    playback.toggle();
    await vi.advanceTimersByTimeAsync(1200);
    audio.breakDown();
    await vi.advanceTimersByTimeAsync(0);
    audio.rejectPlay();
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(logToMain).toHaveBeenCalledTimes(1);
    const [level, scope, line] = logToMain.mock.calls[0];
    expect([level, scope]).toEqual(['warn', 'audio-playback']);
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({
      source: 'device', reason: 'unreachable', mediaError: 4, elapsedMs: 1200, retries: 0,
    });
  });
});
