import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { LocalAsrWorkerRequest } from '../local-asr/localAsrWorkerProtocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsrEvent } from '@cindy/voice-input-core';

const { forkAsrProcess } = vi.hoisted(() => ({ forkAsrProcess: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork: forkAsrProcess } }));

class TestAsrProcess extends EventEmitter {
  pid = 2_147_483_647;
  private language = '';
  private availableAt = 0;
  kill() {
    queueMicrotask(() => this.emit('exit', 0));
    return true;
  }
  postMessage(request: LocalAsrWorkerRequest) {
    const reply = () => {
      if (request.op === 'init') this.language = request.language ?? 'auto';
      this.emit('message', { id: request.id, ok: true, text: this.language });
    };
    if (vi.isFakeTimers() && request.op === 'init') {
      const now = Date.now();
      this.availableAt = Math.max(now, this.availableAt) + 35_000;
      setTimeout(reply, this.availableAt - now);
    } else queueMicrotask(reply);
  }
}

beforeEach(() => {
  forkAsrProcess.mockReset().mockImplementation(() => new TestAsrProcess());
});

const { LocalAsrEngineHost } = await import('../local-asr/localAsrEngineHost.js');

it('finishes a language-specific first dictation across background warm and recovers after shutdown', async () => {
  const host = new LocalAsrEngineHost(() => ({ model: 'model', tokens: 'tokens' }));
  const audio = new Float32Array(1);
  const warm = host.warm();
  expect(host.warm('auto')).toBe(warm);
  const first = host.transcribe(audio, 16_000, 'en');
  await expect(Promise.all([warm, first])).resolves.toEqual([undefined, 'en']);
  const cancelled = host.transcribe(audio, 16_000, 'ja');
  host.shutdown('disabled');
  const retry = host.transcribe(audio, 16_000, 'zh');
  await expect(cancelled).rejects.toThrow(/disabled|stopped/);
  await expect(retry).resolves.toBe('zh');
  host.shutdown();
});

it.each([false, true])('continues queued dictation after prewarm exits (fatal event: %s)', async (fatal) => {
  const child = new TestAsrProcess();
  forkAsrProcess.mockReturnValueOnce(child);
  const host = new LocalAsrEngineHost(() => ({ model: 'model', tokens: 'tokens' }));
  try {
    const warm = expect(host.warm()).rejects.toThrow();
    const first = host.transcribe(new Float32Array(1), 16_000, 'en');
    if (fatal) child.emit('error', 'FatalError');
    child.emit('exit', 134);
    await warm;
    await expect(first).resolves.toBe('en');
    expect(forkAsrProcess).toHaveBeenCalledTimes(2);
  } finally {
    host.shutdown();
  }
});

it('gives a second model its full load timeout after slow prewarm', async () => {
  vi.useFakeTimers();
  const host = new LocalAsrEngineHost(() => ({ model: 'model', tokens: 'tokens' }));
  try {
    const warm = host.warm();
    const first = host.transcribe(new Float32Array(1), 16_000, 'en');
    const result = expect(Promise.all([warm, first])).resolves.toEqual([undefined, 'en']);
    await vi.advanceTimersByTimeAsync(70_000);
    await result;
  } finally {
    host.shutdown();
    vi.useRealTimers();
  }
});

it('waits for the timed-out process to exit before starting its replacement', async () => {
  vi.useFakeTimers();
  const stuck = new TestAsrProcess();
  vi.spyOn(stuck, 'postMessage').mockImplementation(() => undefined);
  const kill = vi.spyOn(stuck, 'kill').mockReturnValue(true);
  const forceKill = vi.spyOn(process, 'kill').mockReturnValue(true);
  forkAsrProcess.mockReturnValueOnce(stuck);
  const host = new LocalAsrEngineHost(() => ({ model: 'model', tokens: 'tokens' }));
  try {
    const timeout = expect(host.warm()).rejects.toThrow('request_timeout');
    await vi.advanceTimersByTimeAsync(60_000);
    await timeout;
    expect(kill).toHaveBeenCalledOnce();
    const retry = host.transcribe(new Float32Array(1), 16_000, 'en');
    await vi.advanceTimersByTimeAsync(1000);
    expect(forceKill).toHaveBeenCalledWith(stuck.pid, 'SIGKILL');
    expect(forkAsrProcess).toHaveBeenCalledTimes(1);
    stuck.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(retry).resolves.toBe('en');
  } finally {
    host.shutdown();
    forceKill.mockRestore();
    vi.useRealTimers();
  }
});

vi.mock('../../../shared/voiceLocalAsr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/voiceLocalAsr')>();
  const hash = (size: number) => createHash('sha256').update(Buffer.alloc(size)).digest('hex');
  return {
    ...actual,
    VOICE_LOCAL_ASR_MODEL_ASSETS: [
      { role: 'model', fileName: 'model.onnx', sha256: hash(8), bytes: 8, extension: 'onnx' },
      { role: 'tokens', fileName: 'tokens.txt', sha256: hash(4), bytes: 4, extension: 'txt' },
    ],
    VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES: 12,
  };
});

const { LocalAsrModelStore } = await import('../local-asr/localAsrModelStore.js');
const { LocalSherpaAsrProvider } = await import('../local-asr/LocalSherpaAsrProvider.js');
const { joinDecodedPieces, planDecodeSegments } = await import('../local-asr/localAsrSegments.js');
const { DownloadError } = await import('../../downloader');
const { VOICE_LOCAL_ASR_MODEL_ASSETS, voiceLocalAsrModelLocalName } = await import('../../../shared/voiceLocalAsr');

let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-offline-asr-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type DownloadCall = { url: string; targetPath: string; expectedSize?: number; sha256?: string };

function fakeDownload(calls: DownloadCall[], fail?: (call: DownloadCall) => Error | undefined) {
  return vi.fn(async (options: DownloadCall) => {
    calls.push(options);
    const error = fail?.(options);
    if (error) throw error;
    fs.writeFileSync(options.targetPath, Buffer.alloc(options.expectedSize ?? 0));
    return { path: options.targetPath, size: options.expectedSize ?? 0, sha256: options.sha256 ?? '', fromCache: false };
  });
}

function createStore(download: ReturnType<typeof fakeDownload>, cdn = 'https://cdn.example.com/') {
  return new LocalAsrModelStore({ dir: () => dir, cdnBaseUrl: () => cdn, download: download as never });
}

describe('LocalAsrModelStore', () => {
  it('downloads every file by content hash from the region CDN and only then reports ready', async () => {
    const calls: DownloadCall[] = [];
    const store = createStore(fakeDownload(calls));
    expect(store.getState().modelState).toBe('missing');
    expect(store.getModelSpec()).toBeNull();

    await store.ensureDownloaded();

    expect(calls.map((call) => call.url)).toEqual(
      VOICE_LOCAL_ASR_MODEL_ASSETS.map((asset) => `https://cdn.example.com/voice-models/${asset.sha256}.${asset.extension}`),
    );
    expect(calls.every((call) => call.sha256 && call.expectedSize)).toBe(true);
    expect(store.getState().modelState).toBe('ready');
    expect(store.getModelSpec()).toEqual({
      model: path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0])),
      tokens: path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[1])),
    });
  });

  it('stops trusting a model file that was replaced after it was verified', async () => {
    const store = createStore(fakeDownload([]));
    await store.ensureDownloaded();
    const modelFile = path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0]));
    fs.rmSync(modelFile);
    fs.writeFileSync(modelFile, Buffer.alloc(8, 1));

    expect(store.getState().modelState).toBe('missing');
    expect(store.getModelSpec()).toBeNull();
  });

  it('reuses complete verified models from a read-only fallback directory without copying and writes new downloads to primary dir', async () => {
    const legacyDir = path.join(dir, 'legacy-asr');
    const clientDir = path.join(dir, 'client-asr');
    const seedStore = new LocalAsrModelStore({
      dir: () => legacyDir,
      cdnBaseUrl: () => 'https://cdn.example.com/',
      download: fakeDownload([]) as never,
    });
    await seedStore.ensureDownloaded();

    const calls: DownloadCall[] = [];
    const attachedStore = new LocalAsrModelStore({
      dir: () => clientDir,
      fallbackDirs: () => [legacyDir],
      cdnBaseUrl: () => 'https://cdn.example.com/',
      download: fakeDownload(calls) as never,
    });
    expect(attachedStore.getState().modelState).toBe('ready');
    expect(attachedStore.getModelSpec()).toEqual({
      model: path.join(legacyDir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0])),
      tokens: path.join(legacyDir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[1])),
    });
    await attachedStore.ensureDownloaded();
    expect(calls).toEqual([]);
    expect(fs.existsSync(clientDir)).toBe(false);

    fs.rmSync(path.join(legacyDir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0])));
    const legacyStale = path.join(legacyDir, '0123456789abcdef-old.onnx');
    fs.writeFileSync(legacyStale, 'keep-legacy');
    expect(attachedStore.getState().modelState).toBe('missing');
    await attachedStore.ensureDownloaded();
    expect(calls.length).toBe(1);
    expect(attachedStore.getState().modelState).toBe('ready');
    expect(attachedStore.getModelSpec()).toEqual({
      model: path.join(clientDir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0])),
      tokens: path.join(legacyDir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[1])),
    });
    expect(fs.existsSync(legacyStale)).toBe(true);
  });

  it.each([
    ['a CDN that is not https', 'http://cdn.example.com', undefined, 'unavailable'],
    ['a checksum mismatch', 'https://cdn.example.com', new DownloadError('CHECKSUM', 'bad hash'), 'checksum'],
    ['a missing CDN object', 'https://cdn.example.com', new DownloadError('HTTP_4XX', 'not found'), 'unavailable'],
  ] as const)('reports %s as a classified failure', async (_name, cdn, error, expected) => {
    const store = createStore(fakeDownload([], () => error), cdn);
    await expect(store.ensureDownloaded()).rejects.toThrow();
    expect(store.getState()).toMatchObject({ modelState: 'failed', downloadError: expected });
  });

  it('treats a cancelled download as missing, not failed', async () => {
    const store = createStore(fakeDownload([], () => new DownloadError('ABORTED', 'cancelled')));
    await expect(store.ensureDownloaded()).rejects.toThrow();
    expect(store.getState().modelState).toBe('missing');
    expect(store.getState().downloadError).toBeUndefined();
  });

  it.each(['mkdir', 'marker'] as const)('classifies %s filesystem failures as disk errors', async (phase) => {
    const error = Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    const realWrite = fs.writeFileSync;
    const mkdir = vi.spyOn(fs, 'mkdirSync');
    const write = vi.spyOn(fs, 'writeFileSync');
    if (phase === 'mkdir') mkdir.mockImplementationOnce(() => { throw error; });
    else write.mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(file).endsWith('.verified.tmp')) throw error;
      return (realWrite as (...values: unknown[]) => void)(file, ...args);
    }) as typeof fs.writeFileSync);
    try {
      const store = createStore(fakeDownload([]));
      await expect(store.ensureDownloaded()).rejects.toThrow('no space left');
      expect(store.getState()).toMatchObject({ modelState: 'failed', downloadError: 'disk' });
    } finally {
      mkdir.mockRestore();
      write.mockRestore();
    }
  });

  it('removes older model versions but leaves files it does not own', async () => {
    fs.writeFileSync(path.join(dir, '0123456789abcdef-old-model.onnx'), 'old');
    fs.writeFileSync(path.join(dir, '0123456789abcdef-old-model.onnx.verified'), '{}');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');

    await createStore(fakeDownload([])).ensureDownloaded();

    expect(fs.readdirSync(dir).sort()).toEqual([
      ...VOICE_LOCAL_ASR_MODEL_ASSETS.flatMap((asset) => {
        const name = voiceLocalAsrModelLocalName(asset);
        return [name, `${name}.verified`];
      }),
      'notes.txt',
    ].sort());
  });

  it.skipIf(process.platform === 'win32')(
    'keeps verified offline ASR models ready across reboot st_dev drift without re-downloading, while rejecting replaced files',
    async () => {
      const initialCalls: DownloadCall[] = [];
      const store = createStore(fakeDownload(initialCalls));
      await store.ensureDownloaded();
      expect(initialCalls).toHaveLength(VOICE_LOCAL_ASR_MODEL_ASSETS.length);

      const modelFile = path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0]));
      const rawMarker = JSON.parse(fs.readFileSync(`${modelFile}.verified`, 'utf8')) as {
        sha256: string;
        stamp: string;
      };
      expect(rawMarker.stamp.split(':')).toHaveLength(5);

      const realDev = fs.statSync(modelFile, { bigint: true }).dev;
      let shift = 0n;
      const realStat = fs.statSync.bind(fs);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        const result = realStat(...args);
        if (shift !== 0n && result && typeof result === 'object' && 'dev' in result) {
          const entry = result as { dev: bigint | number };
          if (BigInt(entry.dev) === realDev) {
            entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
          }
        }
        return result;
      }) as typeof fs.statSync);

      try {
        shift = 7n;
        const offlineCalls: DownloadCall[] = [];
        const afterReboot = createStore(
          fakeDownload(offlineCalls, () => new Error('ENETUNREACH')),
        );
        expect(afterReboot.getState().modelState).toBe('ready');
        expect(afterReboot.getModelSpec()).toEqual({
          model: path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[0])),
          tokens: path.join(dir, voiceLocalAsrModelLocalName(VOICE_LOCAL_ASR_MODEL_ASSETS[1])),
        });
        await afterReboot.ensureDownloaded();
        expect(offlineCalls).toEqual([]);

        fs.rmSync(modelFile);
        fs.writeFileSync(modelFile, Buffer.alloc(VOICE_LOCAL_ASR_MODEL_ASSETS[0].bytes, 2));
        expect(afterReboot.getState().modelState).toBe('missing');
        expect(afterReboot.getModelSpec()).toBeNull();
      } finally {
        statSpy.mockRestore();
      }
    },
  );
});

describe('local ASR decode segments', () => {
  it('cuts long recordings at the quietest moment before the 28-second limit', () => {
    const sampleRate = 100;
    const samples = new Float32Array(40 * sampleRate).fill(0.5);
    samples.fill(0, 22 * sampleRate, 22.5 * sampleRate);
    const segments = planDecodeSegments(samples.length, sampleRate, samples);
    expect(segments).toHaveLength(2);
    expect(segments[0].end).toBeGreaterThanOrEqual(22 * sampleRate);
    expect(segments[0].end).toBeLessThanOrEqual(22.5 * sampleRate);
    expect(segments[1]).toEqual({ start: segments[0].end, end: samples.length });
  });

  it.each([
    [['今天开会。', '明天出发。'], '今天开会。明天出发。'],
    [['Hello there', 'general Kenobi'], 'Hello there general Kenobi'],
    [['用 Cindy', 'works'], '用 Cindy works'],
    [['', '只有一段'], '只有一段'],
  ])('joins %j without spaces around CJK text', (pieces, expected) => {
    expect(joinDecodedPieces(pieces)).toBe(expected);
  });
});

describe('LocalSherpaAsrProvider', () => {
  const sampleRate = 100;
  const seconds = (s: number) => new Int16Array(s * sampleRate).fill(1000).buffer;

  it('keeps earlier speech in the preview once it is committed, and returns the full text', async () => {
    vi.useFakeTimers();
    try {
      const transcribe = vi.fn(async (samples: Float32Array) => `[${Math.round(samples.length / sampleRate)}s]`);
      const provider = new LocalSherpaAsrProvider({
        engine: { warm: vi.fn(async () => undefined), transcribe },
        sampleRate,
        minPartialAudioMs: 0,
        partialIntervalMs: 700,
      });
      const events: AsrEvent[] = [];
      provider.onEvent((event) => events.push(event));
      await provider.start();

      provider.appendAudio(seconds(14));
      await vi.advanceTimersByTimeAsync(700);
      await vi.advanceTimersByTimeAsync(700);
      const partial = events.filter((event) => event.type === 'partial').at(-1);
      expect(partial && 'text' in partial ? partial.text : '').toMatch(/^\[\d+s\] \[\d+s\]$/);

      provider.appendAudio(seconds(2));
      await provider.flushAudio();
      const stable = events.find((event) => event.type === 'stable');
      const pieces = (stable && 'text' in stable ? stable.text : '').match(/\d+/g)?.map(Number) ?? [];
      expect(pieces.reduce((sum, value) => sum + value, 0)).toBe(16);
      await provider.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('transcribes every second of a two-hour recording', async () => {
    vi.useFakeTimers();
    try {
      const provider = new LocalSherpaAsrProvider({
        engine: {
          warm: vi.fn(async () => undefined),
          transcribe: vi.fn(async (samples: Float32Array) =>
            `${Math.round(samples[0]! * 32_768)}+${samples.length}`),
        },
        sampleRate: 1,
        minPartialAudioMs: 0,
        partialIntervalMs: 700,
      });
      const events: AsrEvent[] = [];
      provider.onEvent((event) => events.push(event));
      await provider.start();
      const total = 2 * 60 * 60;
      for (let second = 0; second < total; second += 5) {
        provider.appendAudio(Int16Array.from({ length: 5 }, (_, index) => second + index).buffer);
        await vi.advanceTimersByTimeAsync(700);
      }
      await provider.flushAudio();

      const stable = events.find((event) => event.type === 'stable');
      const pieces = (stable && 'text' in stable ? stable.text : '').match(/\d+\+\d+/g) ?? [];
      let next = 0;
      for (const piece of pieces) {
        const [from, length] = piece.split('+').map(Number);
        expect(from).toBe(next);
        next += length!;
      }
      expect(next).toBe(total);
      await provider.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still returns what was said when undecoded audio passes the memory bound', async () => {
    const provider = new LocalSherpaAsrProvider({
      engine: { warm: vi.fn(async () => undefined), transcribe: vi.fn(async () => '前三十分钟') },
      sampleRate: 1,
      partialIntervalMs: 0,
    });
    const events: AsrEvent[] = [];
    provider.onEvent((event) => events.push(event));
    await provider.start();
    provider.appendAudio(new Int16Array(30 * 60).buffer);
    provider.appendAudio(new Int16Array(10).buffer);
    await provider.flushAudio();

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.find((event) => event.type === 'stable')).toMatchObject({ text: '前三十分钟' });
  });
});
