import { afterEach, describe, expect, it, vi } from 'vitest';
import { HybridAsrProvider } from '../HybridAsrProvider';
import { VoiceInputController } from '../VoiceInputController';
import { VoiceTimelineLogger } from '../VoiceTimelineLogger';
import type { AsrEvent, AsrProvider, AudioTrace } from '../types';

class FakeAsrProvider implements AsrProvider {
  readonly listeners: Array<(event: AsrEvent) => void> = [];
  readonly chunks: ArrayBuffer[] = [];
  startImpl: () => Promise<void> = async () => {
    this.emit({ type: 'connected', at: Date.now() });
  };
  flushImpl: () => Promise<void> = async () => undefined;
  stopImpl: () => Promise<void> = async () => undefined;
  recover?: () => Promise<void>;
  rotateSession?: () => Promise<void>;
  stopped = false;
  flushed = false;

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  emit(event: AsrEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.flushed = false;
    await this.startImpl();
  }

  appendAudio(chunk: ArrayBuffer, _trace?: AudioTrace): void {
    this.chunks.push(chunk);
  }

  async flushAudio(): Promise<void> {
    this.flushed = true;
    await this.flushImpl();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopImpl();
  }
}

function makeChunk(value = 1200): ArrayBuffer {
  const pcm = new Int16Array(320);
  pcm.fill(value);
  return pcm.buffer;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('HybridAsrProvider', () => {
  it('starts immediately via local lane while cloud connects, then hands off one-way to cloud', async () => {
    const cloudGate = deferred<void>();
    const cloud = new FakeAsrProvider();
    cloud.startImpl = async () => {
      await cloudGate.promise;
      cloud.emit({ type: 'connected', at: 20 });
    };
    cloud.flushImpl = async () => {
      cloud.emit({ type: 'stable', text: '帮我查一下 GitHub PR', at: 50 });
    };

    const local = new FakeAsrProvider();
    const observedCloud: string[] = [];
    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({
      cloud,
      local,
      onCloudTranscriptObserved: (text) => observedCloud.push(text),
    });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    expect(hybrid.getStatus().activeSource).toBe('local');
    expect(hybrid.getStatus().localReady).toBe(true);
    expect(hybrid.getStatus().cloudReady).toBe(false);

    hybrid.appendAudio(makeChunk());
    local.emit({ type: 'partial', text: '帮我查一下', at: 10 });
    local.emit({ type: 'stable', text: '帮我查一下几哈', at: 15 });
    expect(events).toEqual([
      { type: 'partial', text: '帮我查一下', at: 10 },
      { type: 'partial', text: '帮我查一下几哈', at: 15 },
    ]);

    cloudGate.resolve();
    await flushAsync();
    expect(cloud.chunks).toHaveLength(1);

    cloud.emit({ type: 'partial', text: '帮我查一下 GitHub', at: 30 });
    expect(hybrid.getStatus().activeSource).toBe('cloud');
    expect(observedCloud).toEqual([]);

    local.emit({ type: 'partial', text: '帮我查一下几哈皮啊', at: 35 });
    expect(events.map((event) => `${event.type}:${'text' in event ? event.text : ''}`)).toEqual([
      'partial:帮我查一下',
      'partial:帮我查一下几哈',
      'connected:',
      'partial:帮我查一下 GitHub',
    ]);

    await hybrid.flushAudio();
    expect(events.at(-1)).toEqual({ type: 'stable', text: '帮我查一下 GitHub PR', at: 50 });
    expect(observedCloud).toEqual(['帮我查一下 GitHub PR']);
    expect(hybrid.getStatus().activeSource).toBe('cloud');
    await hybrid.stop();
  });

  it('falls back seamlessly to local lane when cloud fails to connect offline', async () => {
    const cloud = new FakeAsrProvider();
    cloud.startImpl = async () => {
      throw new Error('Network offline');
    };
    const local = new FakeAsrProvider();
    local.flushImpl = async () => {
      local.emit({ type: 'stable', text: '本地离线识别成功', at: 40 });
    };

    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({ cloud, local });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    hybrid.appendAudio(makeChunk());
    local.emit({ type: 'partial', text: '本地离线', at: 20 });
    await hybrid.flushAudio();

    expect(hybrid.getStatus()).toMatchObject({
      activeSource: 'local',
      cloudFailed: true,
      localReady: true,
      fallbackReason: 'cloud_start_failed',
    });
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'stable', text: '本地离线识别成功', at: 40 });
    await hybrid.stop();
  });

  it('falls back to buffered local transcript when cloud times out on flush', async () => {
    vi.useFakeTimers();
    const neverFlush = deferred<void>();
    const cloud = new FakeAsrProvider();
    cloud.flushImpl = () => neverFlush.promise;
    const local = new FakeAsrProvider();
    local.flushImpl = async () => {
      local.emit({ type: 'stable', text: '超时保底文本', at: 80 });
    };

    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({
      cloud,
      local,
      cloudFlushBudgetMs: 400,
    });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    hybrid.appendAudio(makeChunk());
    local.emit({ type: 'partial', text: '超时保底', at: 20 });

    const flushing = hybrid.flushAudio();
    await vi.advanceTimersByTimeAsync(450);
    await flushing;

    expect(hybrid.getStatus()).toMatchObject({
      activeSource: 'local',
      fallbackReason: 'cloud_flush_timeout',
    });
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '超时保底文本' });
    await hybrid.stop();
  });

  it('falls back to local transcript when cloud disconnects mid-utterance and recovery fails', async () => {
    const cloud = new FakeAsrProvider();
    cloud.recover = async () => {
      throw new Error('Reconnect failed');
    };
    const local = new FakeAsrProvider();
    local.flushImpl = async () => {
      local.emit({ type: 'stable', text: '前半句和后半句都在', at: 90 });
    };

    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({ cloud, local });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    hybrid.appendAudio(makeChunk());
    cloud.emit({ type: 'partial', text: '前半句', at: 20 });
    local.emit({ type: 'partial', text: '前半句和后半句', at: 30 });
    cloud.emit({ type: 'disconnected', at: 40 });
    await flushAsync();

    expect(hybrid.getStatus()).toMatchObject({
      activeSource: 'local',
      cloudFailed: true,
      fallbackReason: 'cloud_disconnected',
    });
    expect(events.some((event) => event.type === 'disconnected')).toBe(false);

    await hybrid.flushAudio();
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '前半句和后半句都在' });
    await hybrid.stop();
  });

  it('stays cloud-only cleanly when local fails to start and rejects only when both fail', async () => {
    const cloud = new FakeAsrProvider();
    cloud.flushImpl = async () => {
      cloud.emit({ type: 'stable', text: 'Cloud only works', at: 20 });
    };
    const brokenLocal = new FakeAsrProvider();
    brokenLocal.startImpl = async () => {
      throw new Error('Simulator unsupported');
    };

    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({ cloud, local: brokenLocal });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    expect(hybrid.getStatus()).toMatchObject({
      activeSource: 'cloud',
      cloudReady: true,
      localFailed: true,
    });
    await hybrid.flushAudio();
    expect(events.at(-1)).toEqual({ type: 'stable', text: 'Cloud only works', at: 20 });
    await hybrid.stop();

    const failingCloud = new FakeAsrProvider();
    failingCloud.startImpl = async () => {
      throw new Error('Login required');
    };
    const bothBroken = new HybridAsrProvider({ cloud: failingCloud, local: brokenLocal });
    await expect(bothBroken.start()).rejects.toThrow('Login required');
  });

  it('respects VoiceInputController bounded refinement deadline without losing submitted text', async () => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    asr.flushImpl = async () => {
      asr.emit({ type: 'stable', text: '原始文本', at: 20 });
    };
    const neverRefine = deferred<{
      accepted: boolean;
      sourceSegmentIds: string[];
      basedOnText: string;
      elapsedMs: number;
    }>();
    const drafts: string[] = [];
    const states: string[] = [];
    const controller = new VoiceInputController({
      asr,
      refiner: {
        refine: () => neverRefine.promise,
      },
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onStateChanged: (next) => states.push(next),
        onDraftChanged: (text) => drafts.push(text),
        onSubmitted: (text, segment) => {
          drafts.push(text);
          return { id: segment.id, segmentIds: [segment.id], startOffset: 0, endOffset: text.length, userTouched: false };
        },
        applyRefinement: () => true,
      },
    });

    await controller.start();
    controller.appendAudio(makeChunk());
    await controller.stop({ refinementDeadlineMs: 500, stableWaitMs: 50 });
    expect(drafts.at(-1)).toBe('原始文本');
    expect(states.at(-1)).toBe('refining');

    await vi.advanceTimersByTimeAsync(550);
    expect(states.at(-1)).toBe('done');
  });

  it('keeps in-flight cloud recovery alive when error is immediately followed by disconnected', async () => {
    const recoverGate = deferred<void>();
    const cloud = new FakeAsrProvider();
    cloud.recover = vi.fn(() => recoverGate.promise);
    const local = new FakeAsrProvider();

    const hybrid = new HybridAsrProvider({ cloud, local });
    await hybrid.start();
    cloud.emit({ type: 'error', message: 'ws reset', at: 10 });
    cloud.emit({ type: 'disconnected', at: 11 });
    expect(hybrid.getStatus().cloudFailed).toBe(false);

    recoverGate.resolve();
    await flushAsync();
    expect(cloud.recover).toHaveBeenCalledOnce();
    expect(hybrid.getStatus().cloudFailed).toBe(false);
    await hybrid.stop();
  });

  it('preserves cloud recovery through VoiceInputController when local lane failed to start', async () => {
    const cloud = new FakeAsrProvider();
    cloud.recover = vi.fn(async () => {
      cloud.emit({ type: 'connected', at: 30 });
    });
    const brokenLocal = new FakeAsrProvider();
    brokenLocal.startImpl = async () => {
      throw new Error('local unavailable');
    };

    const hybrid = new HybridAsrProvider({ cloud, local: brokenLocal });
    const onError = vi.fn();
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => ({
          id: segment.id,
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: text.length,
          userTouched: false,
        }),
        onError,
      },
    });

    await controller.start();
    cloud.emit({ type: 'disconnected', at: 20 });
    await flushAsync();
    expect(cloud.recover).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(hybrid.getStatus().cloudFailed).toBe(false);
    await controller.cancel();
  });

  it('preserves trailing multi-sentence partial text on flush and ignores empty cloud partials', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const events: AsrEvent[] = [];
    const hybrid = new HybridAsrProvider({ cloud, local });
    hybrid.onEvent((event) => events.push(event));

    await hybrid.start();
    local.emit({ type: 'partial', text: '本地预览', at: 10 });
    cloud.emit({ type: 'partial', text: '   ', at: 12 });
    expect(hybrid.getStatus().activeSource).toBe('local');
    expect(events.at(-1)).toEqual({ type: 'partial', text: '本地预览', at: 10 });

    cloud.emit({ type: 'stable', text: '第一句。', at: 20 });
    cloud.emit({ type: 'partial', text: '第一句。第二句', at: 30 });
    await hybrid.flushAudio();
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '第一句。第二句' });
    await hybrid.stop();
  });
});
