import { afterEach, describe, expect, it, vi } from 'vitest';
import { HybridAsrProvider } from '../HybridAsrProvider';
import { VoiceInputController } from '../VoiceInputController';
import { VoiceTimelineLogger } from '../VoiceTimelineLogger';
import type { AsrEvent, AsrProvider } from '../types';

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

  appendAudio(chunk: ArrayBuffer): void {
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

  it('keeps the advancing local draft while cloud replays the start of the recording', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const hybrid = new HybridAsrProvider({ cloud, local });
    const drafts: string[] = [];
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: (text) => drafts.push(text),
        onSubmitted: (text) => { submitted.push(text); return undefined; },
      },
    });

    await controller.start();
    local.emit({ type: 'partial', text: '明天上午开会', at: 1303 });
    cloud.emit({ type: 'partial', text: '明', at: 5610 });
    cloud.emit({ type: 'stable', text: '明天。', at: 5630 });
    local.emit({ type: 'stable', text: '明天上午开会记得带电脑', at: 5700 });
    cloud.emit({ type: 'partial', text: '明天上午开会', at: 5800 });
    expect(drafts).toEqual(['明天上午开会', '明天上午开会记得带电脑']);
    expect(hybrid.getStatus()).toMatchObject({ activeSource: 'local', deferredPreviewCount: 3 });

    cloud.emit({ type: 'partial', text: '明天上午开会，记得带电脑。', at: 6000 });
    expect(hybrid.getStatus().activeSource).toBe('cloud');
    local.emit({ type: 'partial', text: '明天上午开会记得带电脑和水', at: 6010 });
    cloud.emit({ type: 'stable', text: '明早开会，记得带电脑。', at: 6100 });
    expect(drafts.slice(2)).toEqual(['明天上午开会，记得带电脑。', '明早开会，记得带电脑。']);
    await controller.stop();
    expect(submitted).toEqual(['明早开会，记得带电脑。']);
    await controller.start();
    cloud.emit({ type: 'partial', text: '好', at: 6200 });
    expect(drafts.at(-1)).toBe('好');
    expect(hybrid.getStatus().deferredPreviewCount).toBe(0);
    await controller.cancel();
  });

  it('accepts a shorter cloud correction at flush even when it never caught up in character count', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const hybrid = new HybridAsrProvider({ cloud, local });
    const texts: string[] = [];
    hybrid.onEvent((event) => { if ('text' in event) texts.push(event.text); });
    await hybrid.start();
    local.emit({ type: 'stable', text: '明天上午十点三十分', at: 10 });
    cloud.emit({ type: 'stable', text: '明天 10:30', at: 20 });
    expect(texts).toEqual(['明天上午十点三十分']);
    await hybrid.flushAudio();
    expect(texts).toEqual(['明天上午十点三十分', '明天 10:30']);
    expect(hybrid.getStatus().activeSource).toBe('cloud');
    await hybrid.stop();
  });

  it('holds the cloud draft across a disconnect until the local fallback catches up', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const hybrid = new HybridAsrProvider({ cloud, local });
    const texts: string[] = [];
    hybrid.onEvent((event) => { if ('text' in event) texts.push(event.text); });
    await hybrid.start();
    cloud.emit({ type: 'partial', text: '把会议推迟到周五', at: 10 });
    local.emit({ type: 'partial', text: '把', at: 20 });
    cloud.emit({ type: 'disconnected', at: 30 });
    local.emit({ type: 'stable', text: '把会议', at: 40 });
    local.emit({ type: 'partial', text: '把会议推迟到周五下午', at: 50 });
    expect(texts).toEqual(['把会议推迟到周五', '把会议推迟到周五下午']);
    await hybrid.stop();
  });

  it('keeps the confirmed local sentence when cloud flush only has its unfinished prefix', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const complete = '请帮我把会议改到周五下午。';
    local.flushImpl = async () => { local.emit({ type: 'stable', text: complete, at: 35 }); };
    const hybrid = new HybridAsrProvider({ cloud, local });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: (text) => { submitted.push(text); return undefined; },
      },
    });
    await controller.start();
    local.emit({ type: 'partial', text: '请帮我把会议改到周五下午', at: 10 });
    cloud.emit({ type: 'partial', text: '请，帮我', at: 20 });
    await controller.stop();
    expect(submitted).toEqual([complete]);
    expect(hybrid.getStatus().fallbackReason).toBe('cloud_incomplete_after_flush');
  });

  it('waits for the local final when cloud and local show the same unfinished partial', async () => {
    vi.useFakeTimers();
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const release = deferred();
    const complete = '明天上午开会记得带电脑。';
    local.flushImpl = async () => {
      await release.promise;
      local.emit({ type: 'stable', text: complete, at: 70 });
    };
    const hybrid = new HybridAsrProvider({ cloud, local });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: text => { submitted.push(text); return undefined; },
      },
    });
    await controller.start();
    cloud.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 30 });
    local.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 40 });
    const stopping = controller.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(submitted).toEqual([]);
    release.resolve();
    await stopping;
    expect(submitted).toEqual([complete]);
  });

  it.each(['', '周五'])('keeps the late local ending when the local preview is "%s" at stop', async preview => {
    vi.useFakeTimers();
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const release = deferred();
    const complete = '周五下班后取快递。';
    local.flushImpl = async () => {
      await release.promise;
      local.emit({ type: 'stable', text: complete, at: 70 });
    };
    const hybrid = new HybridAsrProvider({ cloud, local, preferLocalFinalOnSlowStart: true });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: text => { submitted.push(text); return undefined; },
      },
    });
    await controller.start();
    cloud.emit({ type: 'partial', text: '周五下班', at: 10 });
    if (preview) local.emit({ type: 'partial', text: preview, at: 15 });
    const stopping = controller.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(submitted).toEqual([]);
    release.resolve();
    await stopping;
    expect(submitted).toEqual([complete]);
    expect(hybrid.getStatus().fallbackReason).toBe('cloud_incomplete_after_flush');
  });

  it.each(['timeout', 'confirmed', 'default', 'unrelated'] as const)(
    'bounds the wait for a first local result and preserves cloud selection (%s)', async mode => {
      vi.useFakeTimers();
      const cloud = new FakeAsrProvider();
      const local = new FakeAsrProvider();
      const releaseCloud = deferred();
      const releaseLocal = deferred();
      const text = '周五下班';
      cloud.flushImpl = async () => {
        await releaseCloud.promise;
        if (mode === 'confirmed') cloud.emit({ type: 'stable', text, at: 30 });
      };
      local.flushImpl = () => releaseLocal.promise;
      const hybrid = new HybridAsrProvider({
        cloud, local, localFlushBudgetMs: 80, preferLocalFinalOnSlowStart: mode !== 'default',
      });
      const finals: string[] = [];
      hybrid.onEvent(event => { if (event.type === 'stable') finals.push(event.text); });
      await hybrid.start();
      cloud.emit({ type: 'partial', text, at: 10 });
      const done = vi.fn();
      const flushing = hybrid.flushAudio().then(done);
      await vi.advanceTimersByTimeAsync(30);
      releaseCloud.resolve();
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'timeout' || mode === 'unrelated') {
        await vi.advanceTimersByTimeAsync(49);
        expect(done).not.toHaveBeenCalled();
        if (mode === 'unrelated') {
          local.emit({ type: 'stable', text: '明年三月的展览', at: 79 });
          releaseLocal.resolve();
        }
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(done).toHaveBeenCalledOnce();
      expect(finals).toEqual([text]);
      releaseLocal.resolve();
      await flushing;
      await hybrid.stop();
    },
  );

  it('keeps an equal confirmed cloud final without waiting for a later local revision', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const text = '明天上午开会记得带电脑。';
    local.flushImpl = async () => { local.emit({ type: 'stable', text: '明天上午开会，记得带电脑。', at: 70 }); };
    const hybrid = new HybridAsrProvider({ cloud, local });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: value => { submitted.push(value); return undefined; },
      },
    });
    await controller.start();
    local.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 10 });
    cloud.emit({ type: 'stable', text, at: 20 });
    await controller.stop();
    expect(submitted).toEqual([text]);
  });

  it('uses a local final that arrived during stop even when its flush times out', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const complete = '明天上午开会记得带电脑。';
    local.flushImpl = async () => {
      local.emit({ type: 'stable', text: complete, at: 70 });
      await new Promise<void>(() => undefined);
    };
    const hybrid = new HybridAsrProvider({ cloud, local, localFlushBudgetMs: 20 });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: value => { submitted.push(value); return undefined; },
      },
    });
    await controller.start();
    local.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 10 });
    cloud.emit({ type: 'stable', text: '明天上午', at: 20 });
    await controller.stop();
    expect(submitted).toEqual([complete]);
  });

  it.each(['partial', 'stable'] as const)('waits for the longer local final if cloud leaves a pre-stop %s prefix', async type => {
    vi.useFakeTimers();
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const release = deferred();
    const complete = '明天上午开会记得带电脑。';
    local.flushImpl = async () => {
      await release.promise;
      local.emit({ type: 'stable', text: complete, at: 70 });
    };
    const hybrid = new HybridAsrProvider({ cloud, local });
    const submitted: string[] = [];
    const controller = new VoiceInputController({
      asr: hybrid,
      logger: new VoiceTimelineLogger(() => undefined),
      callbacks: {
        onDraftChanged: () => undefined,
        onSubmitted: text => { submitted.push(text); return undefined; },
      },
    });
    await controller.start();
    const preview = { type: 'partial' as const, text: '明天上午开会记得带电脑', at: type === 'stable' ? 20 : 40 };
    if (type === 'stable') local.emit(preview);
    cloud.emit({ type, text: '明天，上午', at: 30 });
    if (type === 'partial') local.emit(preview);
    const stopping = controller.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(submitted).toEqual([]);
    release.resolve();
    await stopping;
    expect(submitted).toEqual([complete]);
    expect(hybrid.getStatus().fallbackReason).toBe('cloud_incomplete_after_flush');
  });

  it.each(['unrelated', 'timeout', 'cancel', 'reconfirmed'] as const)(
    'only waits within the local deadline for an unresolved cloud prefix (%s)', async mode => {
      vi.useFakeTimers();
      const cloud = new FakeAsrProvider();
      const local = new FakeAsrProvider();
      const release = deferred();
      local.flushImpl = () => release.promise;
      const hybrid = new HybridAsrProvider({ cloud, local, localFlushBudgetMs: 80 });
      const events: AsrEvent[] = [];
      hybrid.onEvent(event => events.push(event));
      await hybrid.start();
      local.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 10 });
      const text = mode === 'unrelated' ? '明早开会' : '明天上午';
      cloud.emit({ type: 'partial', text, at: 20 });
      if (mode === 'reconfirmed') cloud.flushImpl = async () => { cloud.emit({ type: 'stable', text, at: 30 }); };
      const done = vi.fn();
      const flushing = hybrid.flushAudio().then(done);
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'unrelated' || mode === 'reconfirmed') {
        expect(done).toHaveBeenCalledOnce();
      } else {
        await vi.advanceTimersByTimeAsync(79);
        expect(done).not.toHaveBeenCalled();
        if (mode === 'cancel') await hybrid.stop();
        await vi.advanceTimersByTimeAsync(1);
      }
      release.resolve();
      await flushing;
      const finals = events.filter(event => event.type === 'stable').map(event => event.text);
      expect(finals).toEqual(mode === 'cancel' ? [] : [text]);
      await hybrid.stop();
    },
  );

  it('still accepts a confirmed shorter cloud edit even when its text is a prefix', async () => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const hybrid = new HybridAsrProvider({ cloud, local });
    const events: AsrEvent[] = [];
    hybrid.onEvent(event => events.push(event));
    await hybrid.start();
    local.emit({ type: 'stable', text: '下周一起开会开会', at: 10 });
    cloud.emit({ type: 'partial', text: '下周', at: 20 });
    cloud.flushImpl = async () => { cloud.emit({ type: 'stable', text: '下周一起开会', at: 30 }); };
    await hybrid.flushAudio();
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '下周一起开会' });
    expect(hybrid.getStatus().activeSource).toBe('cloud');
    await hybrid.stop();
  });

  it.each([
    { text: '明天' },
    { text: '明天上午开会', submissionText: '明天' },
  ])('does not let an unfinished local prefix erase confirmed cloud text after disconnect ($text)', async (partial) => {
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const hybrid = new HybridAsrProvider({ cloud, local });
    const events: AsrEvent[] = [];
    hybrid.onEvent(event => events.push(event));
    await hybrid.start();
    cloud.emit({ type: 'stable', text: '明天八点出发', at: 10 });
    local.emit({ type: 'partial', ...partial, at: 20 });
    cloud.emit({ type: 'disconnected', at: 25 });
    await hybrid.flushAudio();
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '明天八点出发' });
    expect(hybrid.getStatus()).toMatchObject({ activeSource: 'cloud', cloudFailed: true });
    await hybrid.stop();
  });

  it.each(['final', 'partial', 'empty', 'error', 'connected', 'default'] as const)(
    'bounds a pending connection only with a fresh local final and desktop opt-in (%s)',
    async mode => {
      vi.useFakeTimers();
      const cloud = new FakeAsrProvider();
      const gate = deferred();
      cloud.startImpl = () => gate.promise;
      cloud.flushImpl = async () => { cloud.emit({ type: 'stable', text: '来自云端', at: 1510 }); };
      const local = new FakeAsrProvider();
      local.flushImpl = async () => {
        if (mode === 'error') throw new Error('local flush failed');
        if (mode !== 'empty') local.emit({ type: mode === 'partial' ? 'partial' : 'stable', text: '本地完整句子', at: 250 });
      };
      const hybrid = new HybridAsrProvider({ cloud, local, preferLocalFinalOnSlowStart: mode !== 'default' });
      const events: AsrEvent[] = [];
      hybrid.onEvent(event => events.push(event));
      await hybrid.start();
      local.emit({ type: 'stable', text: '本地未完成', at: 10 });
      if (mode === 'connected') cloud.emit({ type: 'connected', at: 20 });
      const done = vi.fn();
      const flushing = hybrid.flushAudio().then(done);
      await vi.advanceTimersByTimeAsync(1199);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (mode === 'final') {
        expect(done).toHaveBeenCalledOnce();
        expect(events.at(-1)).toMatchObject({ type: 'stable', text: '本地完整句子' });
        expect(hybrid.getStatus().fallbackReason).toBe('cloud_still_connecting');
      } else {
        expect(done).not.toHaveBeenCalled();
      }
      gate.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await flushing;
      if (mode !== 'final') expect(events.at(-1)).toMatchObject({ type: 'stable', text: '来自云端' });
      await hybrid.stop();
    },
  );

  it('never flushes a new recording when an earlier handshake completes after timeout', async () => {
    vi.useFakeTimers();
    const cloud = new FakeAsrProvider();
    const local = new FakeAsrProvider();
    const first = deferred();
    cloud.startImpl = () => first.promise;
    const hybrid = new HybridAsrProvider({ cloud, local, cloudFlushBudgetMs: 100 });
    await hybrid.start();
    local.emit({ type: 'partial', text: '第一轮', at: 5 });
    const flush = hybrid.flushAudio();
    await vi.advanceTimersByTimeAsync(100);
    await flush;
    await hybrid.stop();
    cloud.startImpl = async () => undefined;
    await hybrid.start();
    hybrid.appendAudio(makeChunk());
    first.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.chunks).toHaveLength(1);
    expect(cloud.flushed).toBe(false);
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
    expect(hybrid.retryCount).toBe(1);

    await hybrid.flushAudio();
    expect(events.at(-1)).toMatchObject({ type: 'stable', text: '前半句和后半句都在' });
    await hybrid.stop();
    expect(hybrid.retryCount).toBe(1);
    await hybrid.start();
    expect(hybrid.retryCount).toBe(0);
    await hybrid.stop();
  });

  it.each(['stable', 'partial'] as const)(
    'submits speech recorded while offline when cloud reconnects after the recovery deadline (local %s)', async mode => {
      vi.useFakeTimers();
      const recoverGate = deferred();
      const cloud = new FakeAsrProvider();
      cloud.recover = vi.fn(() => recoverGate.promise);
      cloud.flushImpl = async () => { cloud.emit({ type: 'stable', text: '带电脑', at: 60 }); };
      const local = new FakeAsrProvider();
      const preview = '明天上午开会记得带电脑';
      const complete = mode === 'stable' ? `${preview}。` : preview;
      local.flushImpl = async () => {
        if (mode === 'partial') await new Promise<void>(() => undefined);
        local.emit({ type: 'stable', text: complete, at: 70 });
      };
      const hybrid = new HybridAsrProvider({ cloud, local, localFlushBudgetMs: 80 });
      const finals: string[] = [];
      hybrid.onEvent(event => { if (event.type === 'stable') finals.push(event.text); });
      const submitted: string[] = [];
      const controller = new VoiceInputController({
        asr: hybrid,
        logger: new VoiceTimelineLogger(() => undefined),
        callbacks: {
          onDraftChanged: () => undefined,
          onSubmitted: text => { submitted.push(text); return undefined; },
        },
      });
      await controller.start();
      controller.appendAudio(makeChunk());
      local.emit({ type: 'partial', text: '明天上午开会', at: 10 });
      cloud.emit({ type: 'partial', text: '明早要开会了', at: 20 });
      cloud.emit({ type: 'disconnected', at: 30 });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(hybrid.getStatus()).toMatchObject({ activeSource: 'local', cloudFailed: true });

      controller.appendAudio(makeChunk());
      local.emit({ type: 'partial', text: preview, at: 40 });
      cloud.emit({ type: 'connected', at: 50 });
      recoverGate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(hybrid.getStatus()).toMatchObject({
        activeSource: 'local', cloudReady: true, cloudFailed: false, fallbackReason: 'cloud_disconnected',
      });

      const stopping = controller.stop();
      await vi.advanceTimersByTimeAsync(80);
      await stopping;
      expect(local.chunks).toHaveLength(2);
      expect(finals).toEqual([complete]);
      expect(submitted).toEqual([complete]);
      expect(cloud.recover).toHaveBeenCalledOnce();
    },
  );

  it('emits nothing and leaves no timer when cancelled at stop after a late cloud reconnect', async () => {
    vi.useFakeTimers();
    const recoverGate = deferred();
    const localGate = deferred();
    const cloud = new FakeAsrProvider();
    cloud.recover = () => recoverGate.promise;
    const local = new FakeAsrProvider();
    local.flushImpl = () => localGate.promise;
    const hybrid = new HybridAsrProvider({ cloud, local });
    const finals: string[] = [];
    hybrid.onEvent(event => { if (event.type === 'stable') finals.push(event.text); });
    await hybrid.start();
    cloud.emit({ type: 'partial', text: '明早要开会了', at: 10 });
    cloud.emit({ type: 'disconnected', at: 20 });
    await vi.advanceTimersByTimeAsync(3_000);
    local.emit({ type: 'partial', text: '明天上午开会记得带电脑', at: 30 });
    cloud.emit({ type: 'connected', at: 40 });
    recoverGate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const flushing = hybrid.flushAudio();
    await vi.advanceTimersByTimeAsync(0);
    await hybrid.stop();
    localGate.resolve();
    await flushing;
    expect(finals).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still submits the cloud final when reconnect finishes within the recovery deadline', async () => {
    vi.useFakeTimers();
    const recoverGate = deferred();
    const cloud = new FakeAsrProvider();
    cloud.recover = () => recoverGate.promise;
    cloud.flushImpl = async () => { cloud.emit({ type: 'stable', text: '明早开会，记得带电脑。', at: 60 }); };
    const local = new FakeAsrProvider();
    local.flushImpl = async () => { local.emit({ type: 'stable', text: '明天上午开会记得带电脑', at: 70 }); };
    const hybrid = new HybridAsrProvider({ cloud, local });
    const finals: string[] = [];
    hybrid.onEvent(event => { if (event.type === 'stable') finals.push(event.text); });
    await hybrid.start();
    cloud.emit({ type: 'partial', text: '明早开会', at: 10 });
    cloud.emit({ type: 'disconnected', at: 20 });
    await vi.advanceTimersByTimeAsync(2_999);
    cloud.emit({ type: 'connected', at: 30 });
    recoverGate.resolve();
    await vi.advanceTimersByTimeAsync(1);

    await hybrid.flushAudio();
    expect(finals).toEqual(['明早开会，记得带电脑。']);
    expect(hybrid.getStatus()).toMatchObject({ activeSource: 'cloud', cloudFailed: false });
    expect(vi.getTimerCount()).toBe(0);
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

  it('returns to cloud after each spaced-out drop, but falls back when it drops again right away', async () => {
    vi.useFakeTimers();
    const cloud = new FakeAsrProvider();
    cloud.recover = vi.fn(async () => undefined);
    const hybrid = new HybridAsrProvider({ cloud, local: new FakeAsrProvider() });
    await hybrid.start();
    for (let drop = 1; drop <= 5; drop += 1) {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      cloud.emit({ type: 'disconnected', at: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      expect(cloud.recover).toHaveBeenCalledTimes(drop);
      expect(hybrid.getStatus().cloudFailed).toBe(false);
    }
    cloud.emit({ type: 'disconnected', at: Date.now() });
    expect(cloud.recover).toHaveBeenCalledTimes(5);
    expect(hybrid.getStatus()).toMatchObject({ cloudFailed: true, activeSource: 'local' });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    cloud.emit({ type: 'disconnected', at: Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.recover).toHaveBeenCalledTimes(5);
    expect(hybrid.getStatus()).toMatchObject({ cloudFailed: true, activeSource: 'local' });
    await hybrid.stop();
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
