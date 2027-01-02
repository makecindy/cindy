import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PcmSpeechPlayer } from '../PcmSpeechPlayer';

function createTestSource() {
  return {
    buffer: null,
    onended: null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
}

class TestAudioContext {
  static latest: TestAudioContext;
  sampleRate = 24_000;
  state = 'running';
  destination = {};
  sources: ReturnType<typeof createTestSource>[] = [];
  private elapsed = 0;
  private runningAt = Date.now();
  get currentTime() {
    return this.elapsed + (this.state === 'running' ? (Date.now() - this.runningAt) / 1000 : 0);
  }
  constructor() {
    TestAudioContext.latest = this;
  }
  resume = vi.fn(async () => {
    if (this.state === 'running') return;
    this.runningAt = Date.now();
    this.state = 'running';
  });
  suspend = vi.fn(async () => {
    this.elapsed = this.currentTime;
    this.state = 'suspended';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  createBuffer = vi.fn(() => ({ copyToChannel: vi.fn<(samples: Float32Array, channel: number) => void>() }));
  decodeAudioData = vi.fn<(data: ArrayBuffer) => Promise<AudioBuffer>>();
  createBufferSource() {
    const source = createTestSource();
    this.sources.push(source);
    return source;
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', TestAudioContext);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  [20, 35],
  [25, 35],
  [35, 35],
  [36, 51],
])('schedules PCM arriving at %i ms at %i ms, buffering only on startup or underrun', async (arrivalMs, startMs) => {
  const player = new PcmSpeechPlayer(vi.fn());
  const pcm = Int16Array.from({ length: 960 }, (_, i) => i - 500);
  const split = 480 * pcm.BYTES_PER_ELEMENT + 1;
  const read = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, arrivalMs));
    return { pcm: pcm.buffer.slice(split), done: true };
  }).mockResolvedValueOnce({ pcm: pcm.buffer.slice(0, split), done: false });
  const playing = player.play(read, 24_000);
  await vi.advanceTimersByTimeAsync(100);
  await playing;
  const context = TestAudioContext.latest;
  expect(context.sources).toHaveLength(2);
  expect(context.sources[0].start).toHaveBeenCalledWith(0.015);
  expect(context.sources[1].start).toHaveBeenCalledWith(startMs / 1000);
  const samples = context.createBuffer.mock.results.flatMap(({ value }) =>
    Array.from(value.copyToChannel.mock.calls[0][0]),
  );
  expect(samples).toEqual(Array.from(pcm, sample => sample / 32768));
  player.close();
});

it('bounds scheduled playback and immediately stops every source when the user interrupts', async () => {
  const level = vi.fn();
  const player = new PcmSpeechPlayer(level);
  const pcm = new Int16Array(24_000).fill(1000).buffer;
  const playing = player.play(
    vi.fn(async () => ({ pcm, done: true })),
    24000,
  );
  const rejected = expect(playing).rejects.toThrow('Playback interrupted');
  await vi.advanceTimersByTimeAsync(0);
  const context = TestAudioContext.latest;
  expect(context.sources.length).toBeGreaterThan(0);
  expect(context.sources.length).toBeLessThanOrEqual(4);
  player.cancel();
  expect(context.sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
  const count = context.sources.length;
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(context.sources).toHaveLength(count);
  expect(level).toHaveBeenLastCalledWith(0);
  player.close();
  expect(context.close).toHaveBeenCalledOnce();
});

it('fences an IPC read that finishes after cancellation', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  let resolve!: (value: { pcm: ArrayBuffer; done: boolean }) => void;
  const playing = player.play(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
    24000,
  );
  const rejected = expect(playing).rejects.toThrow('Playback interrupted');
  await vi.advanceTimersByTimeAsync(0);
  player.cancel();
  resolve({ pcm: new Int16Array(2400).buffer, done: true });
  await rejected;
  expect(TestAudioContext.latest.sources).toHaveLength(0);
  player.close();
});

it('freezes the audio clock and queued samples during a false onset, then continues without rereading', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  const read = vi.fn(async () => ({ pcm: new Int16Array(24_000).buffer, done: true }));
  const started = vi.fn();
  const playing = player.play(read, 24_000, started);
  await vi.advanceTimersByTimeAsync(100);
  const context = TestAudioContext.latest;
  const sourcesBefore = [...context.sources];
  player.pause();
  await vi.advanceTimersByTimeAsync(0);
  const position = context.currentTime;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(context.currentTime).toBe(position);
  expect(context.sources).toEqual(sourcesBefore);
  expect(sourcesBefore.every((source) => source.stop.mock.calls.length === 0)).toBe(true);
  player.resume();
  await vi.advanceTimersByTimeAsync(1_100);
  await playing;
  expect(read).toHaveBeenCalledOnce();
  expect(started).toHaveBeenCalledOnce();
  expect(context.sources.slice(0, sourcesBefore.length)).toEqual(sourcesBefore);
  player.close();
});

it('holds a synthesis response that arrives during noise and cancels a suspended player on teardown', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  player.pause();
  const read = vi.fn(async () => ({ pcm: new Int16Array(2_400).buffer, done: true }));
  const playing = player.play(read, 24_000);
  const rejected = expect(playing).rejects.toThrow('Playback interrupted');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(read).not.toHaveBeenCalled();
  expect(TestAudioContext.latest.sources).toHaveLength(0);
  player.close();
  await rejected;
  player.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(TestAudioContext.latest.state).toBe('closed');
});

function decodedAudio() {
  return {
    duration: 0.1, length: 4800, sampleRate: 48000, numberOfChannels: 2,
    getChannelData: (channel: number) => new Float32Array(4800).fill(channel ? 0.6 : 0.2),
  } as AudioBuffer;
}
it('decodes MP3 with the browser rate and downmixes stereo without reading PCM', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  const context = TestAudioContext.latest;
  context.decodeAudioData.mockResolvedValue(decodedAudio());
  const read = vi.fn();
  const started = vi.fn();
  const data = new Uint8Array([0xff, 0xfb, 1]).buffer;
  const playing = player.play(read, { format: 'mp3', data }, started);
  await vi.advanceTimersByTimeAsync(200);
  await playing;
  expect(context.decodeAudioData).toHaveBeenCalledWith(data);
  expect(context.createBuffer).toHaveBeenCalledWith(1, 4800, 48000);
  const samples = context.createBuffer.mock.results[0].value.copyToChannel.mock.calls[0][0];
  expect(samples[0]).toBeCloseTo(0.4);
  expect(read).not.toHaveBeenCalled();
  expect(started).toHaveBeenCalledOnce();
  player.close();
});

it.each(['cancel', 'close'] as const)('discards a decoder result arriving after %s', async action => {
  const player = new PcmSpeechPlayer(vi.fn());
  const context = TestAudioContext.latest;
  let finish!: (audio: AudioBuffer) => void;
  context.decodeAudioData.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const playing = player.play(vi.fn(), { format: 'mp3', data: new Uint8Array([1]).buffer });
  const rejected = expect(playing).rejects.toThrow('Playback interrupted');
  await vi.advanceTimersByTimeAsync(0);
  player[action]();
  finish(decodedAudio());
  await rejected;
  expect(context.sources).toHaveLength(0);
  player.close();
});

it('fails corrupt MP3 without scheduling noise or falling back to another request', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  TestAudioContext.latest.decodeAudioData.mockRejectedValue(new Error('corrupt audio'));
  const read = vi.fn();
  await expect(player.play(read, { format: 'mp3', data: new Uint8Array([1]).buffer })).rejects.toThrow('corrupt audio');
  expect(TestAudioContext.latest.sources).toHaveLength(0);
  expect(read).not.toHaveBeenCalled();
  player.close();
});

it.each([
  [32_000, 48_000],
  [24_000, 44_100],
  [48_000, 44_100],
  [32_000, 32_000],
])('streams %i Hz PCM on a continuous %i Hz output clock across reads and scheduling slices', async (inputRate, outputRate) => {
  const player = new PcmSpeechPlayer(vi.fn());
  const context = TestAudioContext.latest;
  context.sampleRate = outputRate;
  const input = Int16Array.from({ length: 6019 }, (_, i) => Math.round(18000 * Math.sin(i * 0.13)));
  const chunks = [input.buffer.slice(0, 1), input.buffer.slice(1, 1985), input.buffer.slice(1985), new ArrayBuffer(0)];
  const started = vi.fn();
  const playing = player.play(async () => {
    const pcm = chunks.shift()!;
    if (chunks.length === 1) expect(started).toHaveBeenCalledOnce();
    return { pcm, done: chunks.length === 0 };
  }, inputRate, started);
  await vi.advanceTimersByTimeAsync(400);
  await playing;
  let frame = 0;
  let peakError = 0;
  for (const [i, result] of context.createBuffer.mock.results.entries()) {
    const part: Float32Array = result.value.copyToChannel.mock.calls[0][0];
    expect(context.createBuffer.mock.calls[i]).toEqual([1, part.length, outputRate]);
    expect(context.sources[i].start.mock.calls[0][0]).toBeCloseTo((Math.round(0.015 * outputRate) + frame) / outputRate, 9);
    for (const sample of part) {
      const position = frame++ * inputRate / outputRate;
      const left = Math.floor(position);
      const right = Math.min(left + 1, input.length - 1);
      const expected = (input[left] + (position - left) * (input[right] - input[left])) / 32768;
      peakError = Math.max(peakError, Math.abs(sample - expected));
    }
  }
  expect(frame).toBe(Math.ceil(input.length * outputRate / inputRate));
  expect(peakError).toBeLessThan(1e-7);
  expect(player.playedMilliseconds()).toBe(Math.floor(frame * 1000 / outputRate));
  expect(started).toHaveBeenCalledOnce();
  player.close();
});

it('drains the last PCM sample on a nonempty final read and starts each playback with fresh phase', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  const context = TestAudioContext.latest;
  context.sampleRate = 48_000;
  for (const value of [16384, -16384]) {
    const playing = player.play(async () => ({ pcm: new Int16Array([value]).buffer, done: true }), 32_000);
    await vi.advanceTimersByTimeAsync(50);
    await playing;
    const samples = context.createBuffer.mock.results.at(-1)!.value.copyToChannel.mock.calls[0][0];
    expect([...samples]).toEqual([value / 32768, value / 32768]);
  }
  player.close();
});

it('rejects invalid PCM rates before reading or allocating output', async () => {
  const player = new PcmSpeechPlayer(vi.fn());
  const read = vi.fn();
  await expect(player.play(read, 0)).rejects.toThrow('Invalid speech audio');
  expect(read).not.toHaveBeenCalled();
  player.close();
});
