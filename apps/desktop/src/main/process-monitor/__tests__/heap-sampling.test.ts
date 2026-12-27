import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { readMainHeapSamplingConfig } from '../heap-sampling-config.js';
import { startMainHeapSampling, summarizeSamplingProfile, type SamplingHeapProfileNode } from '../heap-sampling.js';

const APP = 'file:///repo/apps/desktop/.vite/build/bootstrap-electron.js';
const DEP = 'file:///repo/apps/desktop/node_modules/ws/lib/receiver.js';
const WINDOWS_APP = String.raw`C:\fixture\.vite\build\bootstrap-electron.js`;
const MB = 1024 * 1024;

vi.mock('node:inspector', () => ({
  Session: class {
    connect() {}
    disconnect() {}
    post(_method: string, params: object, callback?: (error: null, result: object) => void) {
      if (typeof params === 'function') return params();
      callback?.(null, {
        profile: { head: node('restore', WINDOWS_APP, 0, [node('private value', DEP, MB)]) },
      });
    }
  },
}));

function node(functionName: string, url: string, selfSize: number, children: SamplingHeapProfileNode[] = []): SamplingHeapProfileNode {
  return { callFrame: { functionName, url, lineNumber: 9, columnNumber: 0 }, selfSize, children };
}

describe('summarizeSamplingProfile', () => {
  it.each([
    '/fixture#1/.vite/build/main.js',
    '/fixture?1/.vite/build/main.js',
    String.raw`C:\fixture#1\.vite\build\main.js`,
    String.raw`\\?\C:\fixture\.vite\build\main.js`,
    'file:///fixture/.vite/build/main.js?source=/.vite/build/other.js',
    'file:///fixture/.vite/build/main.js#/.vite/build/other.js',
  ])('distinguishes raw path characters from URL delimiters in %s', url => {
    const summary = summarizeSamplingProfile({ head: node('restore', url, 100) });
    const expected = [{ site: 'restore .vite/build/main.js:10:1', bytes: 100 }];
    expect(summary.byAppFrame).toEqual(expected);
    expect(summary.byAllocationFrame).toEqual(expected);
  });

  it('omits URL parameters, external names and dynamic function text', () => {
    const profile = {
      head: node('private text', APP + '?private#private', 1, [
        node('private', String.raw`C:\node_modules\private\.vite\build\lib.js`, 2),
        node('private', 'https://example.invalid/.vite/build/private.js', 3),
        node('private', '', 4),
      ]),
    };
    const summary = summarizeSamplingProfile(profile);
    expect(summary.byAppFrame).toEqual([{ site: '(anonymous) .vite/build/bootstrap-electron.js:10:1', bytes: 10 }]);
    expect(JSON.stringify(summary)).not.toMatch(/private|repo|node_modules/);
  });

  it('attributes Windows frames without exposing the install directory', () => {
    const summary = summarizeSamplingProfile({ head: node('restore', WINDOWS_APP, 100) });
    expect(summary.byAppFrame).toEqual([{ site: 'restore .vite/build/bootstrap-electron.js:10:1', bytes: 100 }]);
  });

  it('attributes generic and dependency allocations to the nearest app frame', () => {
    const profile = {
      head: node('(root)', '', 0, [
        node('cacheSessionHistory', APP, 1_000, [
          node('parse', '', 50_000),
          node('onMessage', DEP, 0, [node('concat', '', 20_000)]),
        ]),
        node('(garbage collector)', '', 5_000),
      ]),
    };
    const summary = summarizeSamplingProfile(profile);
    expect(summary.totalBytes).toBe(76_000);
    expect(summary.byAppFrame).toEqual([
      { site: 'cacheSessionHistory .vite/build/bootstrap-electron.js:10:1', bytes: 71_000 },
      { site: '(no app frame)', bytes: 5_000 },
    ]);
    expect(summary.byAllocationFrame[0]).toEqual({ site: 'parse', bytes: 50_000 });
  });
});

describe('readMainHeapSamplingConfig', () => {
  it('requires explicit opt-in and bounds the check period', () => {
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      for (const raw of ['{', 'null', '{"mainHeapSampling":"true"}', '{"mainHeapCheckIntervalMs":5000}']) {
        read.mockReturnValue(raw);
        expect(readMainHeapSamplingConfig('fixture')).toBeNull();
      }
      for (const ms of [undefined, 0, '5000', 4999, 60001, 5000.1]) {
        read.mockReturnValue(JSON.stringify({ mainHeapSampling: true, mainHeapCheckIntervalMs: ms }));
        expect(readMainHeapSamplingConfig('fixture')).toEqual({ checkIntervalMs: 15_000 });
      }
      read.mockReturnValue('{"mainHeapSampling":true,"mainHeapCheckIntervalMs":5000}');
      expect(readMainHeapSamplingConfig('fixture')).toEqual({ checkIntervalMs: 5000 });
    } finally {
      read.mockRestore();
    }
  });
});

describe('startMainHeapSampling', () => {
  it('coalesces jumps, ignores dips, preserves periodic profiles and stops both timers', async () => {
    vi.useFakeTimers();
    let stop: (() => void) | undefined;
    try {
      const usage = { ...process.memoryUsage(), heapUsed: 1536 * MB - 1 };
      vi.spyOn(process, 'memoryUsage').mockReturnValue(usage);
      vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
      vi.spyOn(fs.promises, 'readdir').mockResolvedValue([]);
      const write = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
      stop = startMainHeapSampling({
        dir: 'fixture', intervalMs: 60_000, checkIntervalMs: 5000,
        countBridgeMcpSessions: () => 7, log: { info: vi.fn(), warn: vi.fn() },
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(write).not.toHaveBeenCalled();
      usage.heapUsed = 2560 * MB;
      await vi.advanceTimersByTimeAsync(5000);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]![1]).toContain('mcpBridgeSessions=7');
      usage.heapUsed = 1536 * MB;
      await vi.advanceTimersByTimeAsync(5000);
      usage.heapUsed = 3200 * MB;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(write.mock.calls.map(([file]) => String(file))).toEqual([
        expect.stringMatching(/high-2560\.summary\.txt$/),
        expect.stringMatching(/high-3200\.summary\.txt$/),
        expect.stringMatching(/\.heapprofile$/),
        expect.stringMatching(/main-.*\.summary\.txt$/),
      ]);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop?.();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('bounds failed writes, redacts errors and still captures the next level', async () => {
    vi.useFakeTimers();
    let stop: (() => void) | undefined;
    try {
      const usage = { ...process.memoryUsage(), heapUsed: 1536 * MB };
      vi.spyOn(process, 'memoryUsage').mockReturnValue(usage);
      vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
      const write = vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('private file'));
      const log = { info: vi.fn(), warn: vi.fn() };
      stop = startMainHeapSampling({ dir: 'fixture', intervalMs: 30 * 60_000, log });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(write).toHaveBeenCalledTimes(2);
      expect(log.warn.mock.calls).toEqual([['heap sampling dump failed', { stage: 'write', highWaterMb: 1536 }]]);
      usage.heapUsed = 2560 * MB;
      write.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(write).toHaveBeenCalledTimes(3);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop?.();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('writes only a redacted summary for sustained high heap before three minutes', async () => {
    vi.useFakeTimers();
    let stop: (() => void) | undefined;
    try {
      const usage = process.memoryUsage();
      vi.spyOn(process, 'memoryUsage').mockReturnValue({ ...usage, heapUsed: 1600 * MB });
      vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
      const write = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
      const log = { info: vi.fn(), warn: vi.fn() };
      stop = startMainHeapSampling({ dir: 'fixture', intervalMs: 30 * 60_000, log });
      await vi.advanceTimersByTimeAsync(179_000);
      expect(write).toHaveBeenCalledTimes(1);
      const [file, summary] = write.mock.calls[0]!;
      expect(String(file)).toMatch(/\.summary\.txt$/);
      expect(summary).toContain('restore .vite/build/bootstrap-electron.js:10:1');
      expect(summary).toContain('heapUsed=1677721600');
      expect(JSON.stringify([summary, log.info.mock.calls])).not.toMatch(/fixture|private value|repo|node_modules/);
    } finally {
      stop?.();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
