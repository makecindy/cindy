import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import { beginNativeTrace } from '../capture';
import type { TraceCapture } from '../controller';

const native = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  post: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getAppPath: () => '/test-app', getAppMetrics: () => [] },
  BrowserWindow: { fromWebContents: () => null },
  contentTracing: { startRecording: native.start, stopRecording: native.stop },
}));
vi.mock('node:inspector', () => ({
  Session: class {
    connect() {}
    disconnect = native.disconnect;
    post = native.post;
  },
}));

let dir: string;
let valid: boolean;
let captures: TraceCapture[];
const profile = { nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 1 };
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-native-trace-'));
  valid = true;
  captures = [];
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
  native.start.mockReset().mockResolvedValue(undefined);
  native.stop.mockReset().mockImplementation(async () => {
    const file = path.join(dir, 'native-temporary.json');
    await writeFile(file, '{"traceEvents":[]}');
    return file;
  });
  native.post
    .mockReset()
    .mockImplementation((_method, _params, callback) => callback(null, { profile }));
});
afterEach(async () => {
  for (const capture of captures) await capture.stop({ discard: true });
  await rm(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});
function sender() {
  return {
    isDestroyed: () => false,
    once: vi.fn(),
    removeListener: vi.fn(),
    debugger: {
      isAttached: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(async (_method: string) => ({ profile })),
    },
  };
}
async function begin(source = sender(), onSample = vi.fn()) {
  const capture = await beginNativeTrace({
    dir,
    source: source as unknown as WebContents,
    startedAt: Date.now(),
    isCurrent: () => valid,
    onSample,
    onEvent: vi.fn(),
    onStop: async () => {},
  });
  captures.push(capture);
  return capture;
}

it('samples during slow profiler startup and stops sampling after capture', async () => {
  vi.useFakeTimers();
  try {
    const sample = vi.fn();
    let release!: () => void;
    native.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const pending = begin(sender(), sample);
    await vi.advanceTimersByTimeAsync(2_000);
    const count = sample.mock.calls.length;
    release();
    const capture = await pending;
    await capture.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(capture.startup?.at(-1)).toEqual({ stage: 'chromium', outcome: 'ready', durationMs: 2000 });
    expect(count).toBe(2);
    expect(sample).toHaveBeenCalledTimes(count);
  } finally {
    vi.useRealTimers();
  }
});

it('explains partial captures with bounded startup outcomes and no exception text', async () => {
  const source = sender();
  source.debugger.isAttached.mockReset().mockReturnValue(true);
  native.start.mockRejectedValueOnce(new Error('private diagnostic'));
  const capture = await begin(source);
  expect((await capture.stop()).partial).toBe(true);
  expect(capture.startup).toEqual([
    { stage: 'main', outcome: 'ready', durationMs: expect.any(Number) },
    { stage: 'renderer', outcome: 'busy', durationMs: expect.any(Number) },
    { stage: 'chromium', outcome: 'failed', durationMs: expect.any(Number) },
  ]);
  expect(source.debugger.detach).not.toHaveBeenCalled();
});

it('starts one CPU profiler per process and records each startup stage once', async () => {
  const source = sender();
  const capture = await begin(source);
  expect(capture.startup?.map(({ stage, outcome }) => [stage, outcome])).toEqual([
    ['main', 'ready'],
    ['renderer', 'ready'],
    ['chromium', 'ready'],
  ]);
  expect(native.post.mock.calls.filter(([method]) => method === 'Profiler.start')).toHaveLength(1);
  const rendererCalls = source.debugger.sendCommand.mock.calls;
  expect(rendererCalls.filter(([method]) => method === 'Profiler.start')).toHaveLength(1);
  expect(native.start).toHaveBeenCalledOnce();
});

it('keeps complete raw files for a capture whose owner remains current', async () => {
  const capture = await begin();
  const result = await capture.stop();
  expect(result.profiles).toHaveLength(2);
  const categories = native.start.mock.calls[0][0].included_categories;
  expect(categories).toContain('devtools.timeline');
  expect(categories).not.toContain('disabled-by-default-v8.cpu_profiler');
  expect((await readdir(dir)).sort()).toEqual([
    'chromium-trace.json',
    'main.cpuprofile',
    'renderer.cpuprofile',
  ]);
});
it('does not start native tracing for an already-invalidated session', async () => {
  valid = false;
  await expect(begin()).rejects.toThrow('Recording session changed');
  expect(native.start).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});
it('discards raw profiles and Chromium output after invalidation during startup', async () => {
  native.start.mockImplementationOnce(async () => {
    valid = false;
  });
  const capture = await begin();
  expect((await capture.stop()).profiles).toEqual([]);
  expect(native.stop).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual([]);
});
it('discards pending stop results when the account changes before they finish', async () => {
  const source = sender();
  const capture = await begin(source);
  source.debugger.sendCommand.mockImplementationOnce(async () => {
    valid = false;
    return { profile };
  });
  expect((await capture.stop()).profiles).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});
it('honors explicit cancellation even before a new owner generation is committed', async () => {
  const capture = await begin();
  expect((await capture.stop({ discard: true })).profiles).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});
