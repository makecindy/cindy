import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FakeWorker = {
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  posted: unknown[];
  pid?: number;
  on(event: string, listener: (...args: unknown[]) => void): FakeWorker;
  once(event: string, listener: (...args: unknown[]) => void): FakeWorker;
  emit(event: string, ...args: unknown[]): void;
  postMessage(message: unknown): void;
  kill(): void;
};

const m = vi.hoisted(() => {
  const workers: FakeWorker[] = [];
  const createWorker = (): FakeWorker => {
    const worker: FakeWorker = {
      listeners: new Map(),
      posted: [],
      on(event, listener) {
        const list = worker.listeners.get(event) ?? [];
        list.push(listener);
        worker.listeners.set(event, list);
        return worker;
      },
      once(event, listener) {
        const wrapped = (...args: unknown[]) => {
          worker.listeners.set(event, (worker.listeners.get(event) ?? []).filter((entry) => entry !== wrapped));
          listener(...args);
        };
        return worker.on(event, wrapped);
      },
      emit(event, ...args) {
        const listeners = [...(worker.listeners.get(event) ?? [])];
        if (event === 'error' && listeners.length === 0) {
          throw Object.assign(new Error('Unhandled error event'), { code: 'ERR_UNHANDLED_ERROR' });
        }
        for (const listener of listeners) listener(...args);
      },
      postMessage(message) {
        worker.posted.push(message);
      },
      kill() {},
    };
    workers.push(worker);
    return worker;
  };
  return { workers, createWorker };
});

vi.mock('electron', () => ({
  utilityProcess: { fork: vi.fn(() => m.createWorker()) },
}));

import { WakeWordEngine } from '../engine.js';
import type { WakeWordModelSpec } from '../protocol.js';

const spec: WakeWordModelSpec = {
  encoder: '/models/encoder.onnx',
  decoder: '/models/decoder.onnx',
  joiner: '/models/joiner.onnx',
  tokens: '/models/tokens.txt',
  lexicon: '/models/en.phone',
};

describe('WakeWordEngine', () => {
  let dir = '';

  beforeEach(() => {
    m.workers.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-word-engine-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not tear down a replacement worker when a superseded start rejects', async () => {
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    const engine = new WakeWordEngine(vi.fn(), vi.fn());

    const first = engine.start(spec, keywordsPath, 0.25).then(
      () => null,
      (error: unknown) => error,
    );
    const second = engine.start(spec, keywordsPath, 0.18);

    expect(m.workers).toHaveLength(2);
    const init = m.workers[1].posted[0] as { id: number };
    m.workers[1].emit('message', { id: init.id, ok: true });

    await expect(second).resolves.toBeUndefined();
    const firstError = await first;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain('restart');

    const pcm = new ArrayBuffer(4);
    engine.feed(pcm);
    expect(m.workers[1].posted.at(-1)).toEqual(expect.objectContaining({ op: 'audio', pcm }));
    expect(m.workers[0].posted.at(-1)).toEqual(expect.objectContaining({ op: 'init' }));
  });

  it('reuses one initialized worker when the identical keyword file is rewritten after a pause', async () => {
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    const engine = new WakeWordEngine(vi.fn(), vi.fn());
    const starting = engine.start(spec, keywordsPath, 0.25);
    const init = m.workers[0].posted[0] as { id: number };
    m.workers[0].emit('message', { id: init.id, ok: true });
    await starting;
    engine.reset();
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    await engine.start(spec, keywordsPath, 0.25);
    expect(m.workers).toHaveLength(1);
    expect(m.workers[0].posted).toHaveLength(2);
    expect(m.workers[0].posted[1]).toMatchObject({ op: 'reset' });
    engine.stop();
  });

  it('posts a reset request to the active worker without restarting it', async () => {
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    const engine = new WakeWordEngine(vi.fn(), vi.fn());
    const starting = engine.start(spec, keywordsPath, 0.25);
    const init = m.workers[0].posted[0] as { id: number };
    m.workers[0].emit('message', { id: init.id, ok: true });
    await starting;

    engine.reset();

    expect(m.workers).toHaveLength(1);
    expect(m.workers[0].posted.at(-1)).toEqual(expect.objectContaining({ op: 'reset' }));
  });

  it('drops detections that belong to a capture epoch invalidated by reset', async () => {
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    const onDetected = vi.fn();
    const engine = new WakeWordEngine(onDetected, vi.fn());
    const starting = engine.start(spec, keywordsPath, 0.25);
    const init = m.workers[0].posted[0] as { id: number };
    m.workers[0].emit('message', { id: init.id, ok: true });
    await starting;

    engine.feed(new ArrayBuffer(4));
    const audio = m.workers[0].posted.at(-1) as { epoch: number };
    engine.reset();
    engine.feed(new ArrayBuffer(4));
    const nextAudio = m.workers[0].posted.at(-1) as { epoch: number };
    expect(nextAudio.epoch).toBe(audio.epoch + 1);

    m.workers[0].emit('message', { event: 'detected', keyword: 'wake_bot', epoch: audio.epoch });
    expect(onDetected).not.toHaveBeenCalled();
    m.workers[0].emit('message', {
      event: 'detected',
      keyword: 'wake_bot',
      epoch: nextAudio.epoch,
    });
    expect(onDetected).toHaveBeenCalledWith('wake_bot');
  });

  it('surfaces a failed fire-and-forget audio request through onError', async () => {
    const onError = vi.fn();
    const engine = new WakeWordEngine(vi.fn(), onError);
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot' + String.fromCharCode(10));
    const started = engine.start(spec, keywordsPath, 0.25);
    await vi.waitFor(() => expect(m.workers).toHaveLength(1));
    const init = m.workers[0].posted[0] as { id: number };
    m.workers[0].emit('message', { id: init.id, ok: true });
    await started;

    engine.feed(new ArrayBuffer(4));
    const audio = m.workers[0].posted.at(-1) as { id: number; op: string };
    expect(audio.op).toBe('audio');
    m.workers[0].emit('message', { id: audio.id, ok: false, error: 'decode failed (EIO)' });
    expect(onError).toHaveBeenCalledWith('decode failed (EIO)');
  });

  it('ignores reset when no worker is running', () => {
    const engine = new WakeWordEngine(vi.fn(), vi.fn());
    expect(() => engine.reset()).not.toThrow();
    expect(m.workers).toHaveLength(0);
  });

  it('routes utility process errors through cleanup and onError', async () => {
    const keywordsPath = path.join(dir, 'keywords.txt');
    fs.writeFileSync(keywordsPath, 'HH AY1 @wake_bot\n');
    const onError = vi.fn();
    const engine = new WakeWordEngine(vi.fn(), onError);
    const starting = engine.start(spec, keywordsPath, 0.25).then(
      () => null,
      (error: unknown) => error,
    );

    expect(() => m.workers[0].emit('error', new Error('V8 fatal'))).not.toThrow();

    const startError = await starting;
    expect(startError).toBeInstanceOf(Error);
    expect((startError as Error).message).toContain('wake word worker error');
    expect(onError).toHaveBeenCalledWith('worker_error');
    m.workers[0].emit('exit', 1);
    expect(onError).toHaveBeenCalledOnce();
  });
});
