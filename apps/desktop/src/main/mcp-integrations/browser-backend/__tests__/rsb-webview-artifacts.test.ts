import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

import { RsbWebviewArtifacts } from '../rsb-webview-artifacts.js';

function artifactHarness() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const session = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const group = listeners.get(event) ?? new Set();
      group.add(listener);
      listeners.set(event, group);
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const wc = { session } as unknown as WebContents;
  const emitDownload = (
    item: ReturnType<typeof downloadItem>,
    event: { preventDefault?: () => void } = {},
    target: WebContents = wc,
  ) => {
    for (const listener of listeners.get('will-download') ?? []) {
      listener(event, item, target);
    }
  };
  const anotherTab = (): WebContents => ({ session }) as unknown as WebContents;
  return { wc, emitDownload, anotherTab };
}

function downloadItem(
  finalState: 'completed' | 'cancelled' | 'interrupted',
  options: { totalBytes?: number; receivedBytes?: number } = {},
) {
  let savePath = '';
  let doneListener: ((...args: unknown[]) => void) | undefined;
  let updateListener: ((...args: unknown[]) => void) | undefined;
  let receivedBytes = options.receivedBytes ?? options.totalBytes ?? 5;
  return {
    getFilename: () => '../unsafe?.txt',
    getURL: () => 'https://example.test/download',
    getMimeType: () => 'text/plain',
    getTotalBytes: () => options.totalBytes ?? 5,
    getReceivedBytes: () => receivedBytes,
    setSavePath: vi.fn((value: string) => {
      savePath = value;
      fs.writeFileSync(value, 'hello');
    }),
    cancel: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'updated') updateListener = listener;
    }),
    once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'done') doneListener = listener;
    }),
    finish: () => doneListener?.({}, finalState),
    update: (value: number) => {
      receivedBytes = value;
      updateListener?.();
    },
    savedPath: () => savePath,
  };
}

let root = '';

function createArtifacts(
  downloadGraceMs = 0,
  isAgentTab: (wc: WebContents) => boolean = () => true,
): RsbWebviewArtifacts {
  return new RsbWebviewArtifacts(() => root, { warn: vi.fn() }, downloadGraceMs, isAgentTab);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-browser-artifact-test-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('RsbWebviewArtifacts', () => {
  it('reclaims artifact roots left by a dead process before reuse', async () => {
    const staleRoot = path.join(root, 'process-99999999');
    await fs.promises.mkdir(staleRoot, { recursive: true });
    await fs.promises.writeFile(path.join(staleRoot, 'stale.txt'), 'stale');
    const harness = artifactHarness();
    const artifacts = createArtifacts();

    await artifacts.capture(
      harness.wc,
      { sessionId: 'startup-cleanup', timeoutMs: 1000 },
      async () => undefined,
    );

    expect(fs.existsSync(staleRoot)).toBe(false);
  });

  it('stores a completed download in an isolated directory with a safe name', async () => {
    const harness = artifactHarness();
    const item = downloadItem('completed');
    const event = { preventDefault: vi.fn() };
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'session/one', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(item, event);
        setTimeout(() => item.finish(), 0);
        return 'clicked';
      },
    );

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(result.value).toBe('clicked');
    expect(result.downloads).toEqual([
      expect.objectContaining({
        fileName: 'unsafe.txt',
        state: 'completed',
        bytes: 5,
      }),
    ]);
    expect(result.downloads[0].path).toBe(item.savedPath());
    expect(fs.readFileSync(item.savedPath(), 'utf8')).toBe('hello');
  });

  it('removes partial files after a cancelled download', async () => {
    const harness = artifactHarness();
    const item = downloadItem('cancelled');
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'session-two', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(item);
        setTimeout(() => item.finish(), 0);
      },
    );

    expect(result.downloads[0]).toMatchObject({ state: 'cancelled' });
    expect(result.downloads[0].path).toBeUndefined();
    expect(fs.existsSync(item.savedPath())).toBe(false);
  });

  it('cancels downloads outside an active agent action instead of opening the system save dialog', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts();
    await artifacts.capture(harness.wc, { sessionId: 'session-three' }, async () => undefined);

    const item = downloadItem('completed');
    const event = { preventDefault: vi.fn() };
    harness.emitDownload(item, event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(item.setSavePath).not.toHaveBeenCalled();
  });

  it('spares a manual download in a tab the agent does not own but still cancels it on the agent tab (#24615)', async () => {
    const harness = artifactHarness();
    const userTab = harness.anotherTab();
    const artifacts = createArtifacts(0, (wc) => wc === harness.wc);
    await artifacts.capture(harness.wc, { sessionId: 'agent-tab' }, async () => undefined);

    const item = downloadItem('completed');
    const event = { preventDefault: vi.fn() };
    harness.emitDownload(item, event, userTab);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(item.setSavePath).not.toHaveBeenCalled();
    expect(item.cancel).not.toHaveBeenCalled();

    harness.emitDownload(item, event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('allows another backend on the shared session to capture without cancelling its download', async () => {
    const harness = artifactHarness();
    const idle = createArtifacts();
    const active = createArtifacts();
    try {
      await idle.capture(harness.wc, { sessionId: 'idle' }, async () => undefined);
      const event = { preventDefault: vi.fn() };
      const item = downloadItem('completed');
      const result = await active.capture(harness.wc, { sessionId: 'active' }, async () => {
        harness.emitDownload(item, event);
        item.finish();
      });
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(result.downloads).toHaveLength(1);
      expect(item.setSavePath).toHaveBeenCalledTimes(1);
    } finally {
      await idle.dispose();
      await active.dispose();
    }
  });

  it('captures a download that starts after the action returns', async () => {
    const harness = artifactHarness();
    const item = downloadItem('completed');
    const artifacts = createArtifacts(100);

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'delayed-download', timeoutMs: 1_000 },
      async () => {
        setTimeout(() => {
          harness.emitDownload(item);
          setTimeout(() => item.finish(), 0);
        }, 10);
        return 'clicked';
      },
    );

    expect(result.downloads).toHaveLength(1);
    expect(result.downloads[0].state).toBe('completed');
  });

  it('limits artifact diagnostics to the requested session', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts();

    for (const sessionId of ['session-a', 'session-b']) {
      const item = downloadItem('completed');
      await artifacts.capture(
        harness.wc,
        { sessionId, timeoutMs: 1_000 },
        async () => {
          harness.emitDownload(item);
          setTimeout(() => item.finish(), 0);
        },
      );
    }

    expect(artifacts.diagnostics('session-a').recentArtifacts).toHaveLength(1);
    expect(artifacts.diagnostics('session-b').recentArtifacts).toHaveLength(1);
    expect(artifacts.diagnostics('session-c').recentArtifacts).toHaveLength(0);
  });

  it('cancels a download that exceeds the per-file quota before saving', async () => {
    const harness = artifactHarness();
    const item = downloadItem('cancelled', { totalBytes: 32 * 1024 * 1024 + 1 });
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'quota-file', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(item);
        setTimeout(() => item.finish(), 0);
      },
    );

    expect(item.cancel).toHaveBeenCalledTimes(1);
    expect(item.setSavePath).not.toHaveBeenCalled();
    expect(result.downloads[0]).toMatchObject({ state: 'cancelled' });
  });

  it('cancels a download that crosses the quota while streaming', async () => {
    const harness = artifactHarness();
    const item = downloadItem('cancelled', { totalBytes: 0, receivedBytes: 0 });
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'quota-stream', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(item);
        item.update(32 * 1024 * 1024 + 1);
        setTimeout(() => item.finish(), 0);
      },
    );

    expect(item.setSavePath).toHaveBeenCalledTimes(1);
    expect(item.cancel).toHaveBeenCalledTimes(1);
    expect(result.downloads[0]).toMatchObject({ state: 'cancelled' });
    expect(fs.existsSync(item.savedPath())).toBe(false);
  });

  it('counts streaming bytes beyond a declared total toward the capture quota', async () => {
    const harness = artifactHarness();
    const items = Array.from({ length: 4 }, () => (
      downloadItem('completed', { totalBytes: 16 * 1024 * 1024 })
    ));
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'quota-known-total-overrun', timeoutMs: 1000 },
      async () => {
        for (const item of items) harness.emitDownload(item);
        items[3].update(17 * 1024 * 1024);
        setTimeout(() => {
          for (const item of items) item.finish();
        }, 0);
      },
    );

    expect(items[3].cancel).toHaveBeenCalledTimes(1);
    expect(result.downloads.map((artifact) => artifact.state)).toEqual([
      'completed',
      'completed',
      'completed',
      'cancelled',
    ]);
  });

  it('bounds both download count and total bytes for one action', async () => {
    const harness = artifactHarness();
    const items = Array.from({ length: 9 }, () => (
      downloadItem('completed', { totalBytes: 20 * 1024 * 1024 })
    ));
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'quota-capture', timeoutMs: 1000 },
      async () => {
        for (const item of items) harness.emitDownload(item);
        setTimeout(() => {
          for (const item of items) item.finish();
        }, 0);
      },
    );

    expect(result.downloads).toHaveLength(8);
    expect(items.slice(0, 3).every((item) => item.setSavePath.mock.calls.length === 1)).toBe(true);
    expect(items[3].cancel).toHaveBeenCalledTimes(1);
    expect(items[8].cancel).toHaveBeenCalledTimes(1);
    expect(result.downloads.slice(3).every((artifact) => artifact.state === 'cancelled')).toBe(true);
  });

  it('releases reserved bytes after a download is cancelled', async () => {
    const harness = artifactHarness();
    const cancelled = downloadItem('cancelled', { totalBytes: 32 * 1024 * 1024 });
    const later = [
      downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
      downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
    ];
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'quota-release', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(cancelled);
        cancelled.finish();
        for (const item of later) harness.emitDownload(item);
        setTimeout(() => {
          for (const item of later) item.finish();
        }, 0);
      },
    );

    expect(later.every((item) => item.setSavePath.mock.calls.length === 1)).toBe(true);
    expect(result.downloads.map((artifact) => artifact.state)).toEqual([
      'cancelled',
      'completed',
      'completed',
    ]);
  });

  it('removes retained artifacts when the backend is disposed', async () => {
    const harness = artifactHarness();
    const item = downloadItem('completed');
    const artifacts = createArtifacts();

    const result = await artifacts.capture(
      harness.wc,
      { sessionId: 'dispose-cleanup', timeoutMs: 1000 },
      async () => {
        harness.emitDownload(item);
        setTimeout(() => item.finish(), 0);
      },
    );
    const artifactPath = result.downloads[0].path;

    expect(artifactPath).toBeDefined();
    await artifacts.dispose();
    expect(fs.existsSync(artifactPath!)).toBe(false);
  });

  it('evicts the oldest files when retained bytes exceed the global budget', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts();
    const savedPaths: string[] = [];

    for (let captureIndex = 0; captureIndex < 5; captureIndex += 1) {
      const items = [
        downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
        downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
      ];
      await artifacts.capture(
        harness.wc,
        { sessionId: 'quota-retained', timeoutMs: 1000 },
        async () => {
          for (const item of items) harness.emitDownload(item);
          setTimeout(() => {
            for (const item of items) item.finish();
          }, 0);
        },
      );
      savedPaths.push(...items.map((item) => item.savedPath()));
    }

    expect(fs.existsSync(savedPaths[0])).toBe(false);
    expect(fs.existsSync(savedPaths[1])).toBe(false);
    expect(fs.existsSync(savedPaths.at(-1)!)).toBe(true);
  });

  it('returns after short settleMs, accepts late downloads in background grace, and reports them once per owning session', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const startedAt = Date.now();

    const evalRes = await artifacts.capture(
      harness.wc,
      { sessionId: 'session-a', timeoutMs: 1_000, settleMs: 20, backgroundGrace: true },
      async () => 'ok',
    );
    const elapsedMs = Date.now() - startedAt;

    expect(evalRes).toEqual({ value: 'ok', downloads: [] });
    expect(elapsedMs).toBeLessThan(300);

    const lateItem = downloadItem('completed');
    const event = { preventDefault: vi.fn() };
    harness.emitDownload(lateItem, event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(lateItem.setSavePath).toHaveBeenCalledTimes(1);
    lateItem.finish();
    await Promise.resolve();

    expect(artifacts.diagnostics('session-a').recentArtifacts).toHaveLength(1);
    expect(artifacts.takeLateDownloads(harness.wc, 'session-b')).toEqual([]);
    const delivered = artifacts.takeLateDownloads(harness.wc, 'session-a');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ fileName: 'unsafe.txt', state: 'completed', path: lateItem.savedPath() });
    expect(artifacts.takeLateDownloads(harness.wc, 'session-a')).toEqual([]);
    await artifacts.dispose();
  });

  it('allows a follow-up capture during the background window without throwing or cross-attributing downloads', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-a', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => 'first',
    );

    const prevItem = downloadItem('completed');
    harness.emitDownload(prevItem);

    const nextItem = downloadItem('completed');
    const nextRes = await artifacts.capture(
      harness.wc,
      { sessionId: 'session-a', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => {
        prevItem.finish();
        harness.emitDownload(nextItem);
        setTimeout(() => nextItem.finish(), 0);
        return 'second';
      },
    );

    expect(nextRes.value).toBe('second');
    expect(nextRes.downloads).toHaveLength(1);
    expect(nextRes.downloads[0]!.path).toBe(nextItem.savedPath());
    const late = artifacts.takeLateDownloads(harness.wc, 'session-a');
    expect(late).toHaveLength(1);
    expect(late[0]!.path).toBe(prevItem.savedPath());
    await artifacts.dispose();
  });

  it('cleans up background captures and late downloads on clearTab, destroyed, clearSession, and dispose', async () => {
    const wcEvents = new Map<string, Set<() => void>>();
    const harness = artifactHarness();
    Object.assign(harness.wc, {
      once: (ev: string, fn: () => void) => {
        const set = wcEvents.get(ev) ?? new Set();
        set.add(fn);
        wcEvents.set(ev, set);
      },
      removeListener: (ev: string, fn: () => void) => { wcEvents.get(ev)?.delete(fn); },
    });
    const artifacts = createArtifacts(1_500);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-a', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => 'first',
    );
    const inFlight = downloadItem('cancelled');
    harness.emitDownload(inFlight);
    await artifacts.clearSession('session-a');
    expect(inFlight.cancel).toHaveBeenCalledTimes(1);
    expect(artifacts.takeLateDownloads(harness.wc, 'session-a')).toEqual([]);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-a', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => 'second',
    );
    const onDestroy = downloadItem('cancelled');
    harness.emitDownload(onDestroy);
    for (const fn of [...(wcEvents.get('destroyed') ?? [])]) fn();
    await Promise.resolve();
    expect(onDestroy.cancel).toHaveBeenCalledTimes(1);
    await artifacts.dispose();
  });

  it('preserves remaining grace window for async follow-up downloads even when an initial download starts immediately', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const first = downloadItem('completed');
    const second = downloadItem('completed');

    const res = await artifacts.capture(
      harness.wc,
      { sessionId: 'session-multi', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => {
        harness.emitDownload(first);
        first.finish();
        return 'ok';
      },
    );
    expect(res.downloads).toHaveLength(1);
    expect(res.downloads[0]!.path).toBe(first.savedPath());

    const event = { preventDefault: vi.fn() };
    harness.emitDownload(second, event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    second.finish();
    await Promise.resolve();

    const late = artifacts.takeLateDownloads(harness.wc, 'session-multi');
    expect(late).toHaveLength(1);
    expect(late[0]!.path).toBe(second.savedPath());
    await artifacts.dispose();
  });

  it('blocks background handoff when clearSession runs mid-action and preserves completed files on clearSession', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-cleared', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => {
        await artifacts.clearSession('session-cleared');
        return 'done';
      },
    );
    const afterClearEvent = { preventDefault: vi.fn() };
    harness.emitDownload(downloadItem('completed'), afterClearEvent);
    expect(afterClearEvent.preventDefault).toHaveBeenCalledTimes(1);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-retain', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => 'ok',
    );
    const finished = downloadItem('completed');
    harness.emitDownload(finished);
    finished.finish();
    await Promise.resolve();
    const savedPath = finished.savedPath();
    await artifacts.clearSession('session-retain');
    expect(fs.existsSync(savedPath)).toBe(true);
    await artifacts.dispose();
  });

  it('does not report background count-quota overflow downloads in lateDownloads', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);

    await artifacts.capture(
      harness.wc,
      { sessionId: 'session-quota', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => 'ok',
    );
    const items = Array.from({ length: 10 }, () => downloadItem('completed'));
    for (const item of items) {
      harness.emitDownload(item);
      item.finish();
    }
    await Promise.resolve();

    const late = artifacts.takeLateDownloads(harness.wc, 'session-quota');
    expect(late).toHaveLength(8);
    await artifacts.dispose();
  });

  it('shares count and byte quotas seamlessly across foreground and follow-up background downloads', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const fgItems = [
      downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
      downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
    ];

    const res = await artifacts.capture(
      harness.wc,
      { sessionId: 'session-shared-quota', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
      async () => {
        for (const item of fgItems) {
          harness.emitDownload(item);
          item.finish();
        }
        return 'ok';
      },
    );
    expect(res.downloads.map((d) => d.state)).toEqual(['completed', 'completed']);

    const bgOverflow = downloadItem('completed', { totalBytes: 1024 });
    harness.emitDownload(bgOverflow);
    bgOverflow.finish();
    await Promise.resolve();

    expect(bgOverflow.cancel).toHaveBeenCalledTimes(1);
    const late = artifacts.takeLateDownloads(harness.wc, 'session-shared-quota');
    expect(late).toHaveLength(1);
    expect(late[0]!.state).toBe('cancelled');
    await artifacts.dispose();
  });

  it('preserves completed background downloads and cleans discarded foreground downloads on timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const finishedFg = downloadItem('completed');
    const stalledFg = downloadItem('cancelled');
    const bgItem = downloadItem('completed');
    let markActionEntered!: () => void;
    const actionEntered = new Promise<void>((resolve) => {
      markActionEntered = resolve;
    });

    try {
      const capturePromise = artifacts.capture(
        harness.wc,
        { sessionId: 'session-fg-timeout', timeoutMs: 40, settleMs: 10, backgroundGrace: true },
        async () => {
          harness.emitDownload(finishedFg);
          finishedFg.finish();
          harness.emitDownload(stalledFg);
          markActionEntered();
          return 'ok';
        },
      );
      const rejection = expect(capturePromise).rejects.toThrow('download did not finish within 40ms');

      await actionEntered;
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(15);
      harness.emitDownload(bgItem);
      bgItem.finish();

      await vi.advanceTimersByTimeAsync(40);
      await rejection;

      expect(stalledFg.cancel).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(finishedFg.savedPath())).toBe(false);
      expect(fs.existsSync(bgItem.savedPath())).toBe(true);
      expect(artifacts.diagnostics('session-fg-timeout').recentArtifacts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await artifacts.dispose();
    }
  });

  it('removes discarded foreground downloads and empty directory when timeout has no background downloads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const finishedFg = downloadItem('completed');
    const stalledFg = downloadItem('cancelled');
    let markActionEntered!: () => void;
    const actionEntered = new Promise<void>((resolve) => {
      markActionEntered = resolve;
    });

    try {
      const capturePromise = artifacts.capture(
        harness.wc,
        { sessionId: 'session-fg-timeout-empty', timeoutMs: 40, settleMs: 10, backgroundGrace: true },
        async () => {
          harness.emitDownload(finishedFg);
          finishedFg.finish();
          harness.emitDownload(stalledFg);
          markActionEntered();
          return 'ok';
        },
      );
      const rejection = expect(capturePromise).rejects.toThrow('download did not finish within 40ms');

      await actionEntered;
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(55);
      await rejection;

      expect(stalledFg.cancel).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(finishedFg.savedPath())).toBe(false);
      expect(fs.existsSync(path.dirname(finishedFg.savedPath()))).toBe(false);
      expect(artifacts.diagnostics('session-fg-timeout-empty').recentArtifacts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      await artifacts.dispose();
    }
  });

  it('aborts cancelled capture before running action when clearSession runs during mkdtemp and isolates another session window on the same tab', async () => {
    const harness = artifactHarness();
    const artifacts = createArtifacts(1_500);
    const origMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
    let markMkdtempEntered!: () => void;
    const mkdtempEntered = new Promise<void>((resolve) => {
      markMkdtempEntered = resolve;
    });
    let releaseMkdtemp!: () => void;
    const mkdtempGate = new Promise<void>((resolve) => {
      releaseMkdtemp = resolve;
    });
    let mkdtempSpy: { mockRestore(): void } | undefined;

    try {
      await artifacts.capture(
        harness.wc,
        { sessionId: 'session-A', timeoutMs: 1_000, settleMs: 0, backgroundGrace: true },
        async () => 'session-a-ok',
      );

      mkdtempSpy = vi.spyOn(fs.promises, 'mkdtemp').mockImplementationOnce(async (prefix, options) => {
        markMkdtempEntered();
        await mkdtempGate;
        return origMkdtemp(prefix, options as never);
      });

      const sessionBAction = vi.fn(async () => {
        harness.emitDownload(downloadItem('completed'));
        return 'should-not-run';
      });
      const pendingCapture = artifacts.capture(
        harness.wc,
        { sessionId: 'session-B', timeoutMs: 1_000, settleMs: 10, backgroundGrace: true },
        sessionBAction,
      );

      await mkdtempEntered;
      await artifacts.clearSession('session-B');
      releaseMkdtemp();

      await expect(pendingCapture).rejects.toThrow('browser session was cleared');
      expect(sessionBAction).not.toHaveBeenCalled();
      expect(artifacts.takeLateDownloads(harness.wc, 'session-A')).toEqual([]);
      expect(artifacts.takeLateDownloads(harness.wc, 'session-B')).toEqual([]);

      const sessionALate = downloadItem('completed');
      harness.emitDownload(sessionALate);
      sessionALate.finish();
      await Promise.resolve();
      expect(artifacts.takeLateDownloads(harness.wc, 'session-A')).toHaveLength(1);
    } finally {
      mkdtempSpy?.mockRestore();
      await artifacts.dispose();
    }
  });

  it('skips background handoff and releases destroyed listener when webContents is destroyed during settle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const harness = artifactHarness();
    let destroyed = false;
    const destroyedHandlers = new Set<() => void>();
    Object.assign(harness.wc, {
      isDestroyed: () => destroyed,
      once: vi.fn((event: string, fn: () => void) => {
        if (event === 'destroyed') destroyedHandlers.add(fn);
      }),
      removeListener: vi.fn((event: string, fn: () => void) => {
        if (event === 'destroyed') destroyedHandlers.delete(fn);
      }),
    });
    const artifacts = createArtifacts(1_500);
    let markActionDone!: () => void;
    const actionDone = new Promise<void>((resolve) => { markActionDone = resolve; });
    try {
      const pending = artifacts.capture(
        harness.wc,
        { sessionId: 'session-destroy-settle', timeoutMs: 1_000, settleMs: 50, backgroundGrace: true },
        async () => {
          markActionDone();
          return 'ok';
        },
      );
      await actionDone;
      await Promise.resolve();
      expect(destroyedHandlers.size).toBe(1);

      destroyed = true;
      for (const fn of [...destroyedHandlers]) {
        destroyedHandlers.delete(fn);
        fn();
      }
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toEqual({ value: 'ok', downloads: [] });
      expect(destroyedHandlers.size).toBe(0);

      const postDestroyEvent = { preventDefault: vi.fn() };
      harness.emitDownload(downloadItem('completed'), postDestroyEvent);
      expect(postDestroyEvent.preventDefault).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await artifacts.dispose();
    }
  });

  it('preserves accepting background capture directories across retention eviction and removes empty dirs once closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const harness = artifactHarness();
    const otherTab = harness.anotherTab();
    const artifacts = createArtifacts(1_500);
    const evictViaOtherTab = async () => {
      for (let i = 0; i < 5; i += 1) {
        const pressureItems = [
          downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
          downloadItem('completed', { totalBytes: 32 * 1024 * 1024 }),
        ];
        await artifacts.capture(
          otherTab,
          { sessionId: 'session-pressure', timeoutMs: 1_000, settleMs: 0, backgroundGrace: true },
          async () => {
            for (const item of pressureItems) {
              harness.emitDownload(item, {}, otherTab);
              item.finish();
            }
            return 'ok';
          },
        );
      }
    };
    try {
      const startB = await artifacts.capture(
        harness.wc,
        { sessionId: 'session-keep-dir', timeoutMs: 1_000, settleMs: 0, backgroundGrace: true },
        async () => 'ok',
      );
      expect(startB).toEqual({ value: 'ok', downloads: [] });

      const bFirst = downloadItem('completed', { totalBytes: 32 * 1024 * 1024 });
      harness.emitDownload(bFirst);
      bFirst.finish();
      await Promise.resolve();
      const bDir = path.dirname(bFirst.savedPath());
      expect(fs.existsSync(bFirst.savedPath())).toBe(true);

      await evictViaOtherTab();
      expect(fs.existsSync(bFirst.savedPath())).toBe(false);
      expect(fs.existsSync(bDir)).toBe(true);

      const bSecond = downloadItem('completed');
      harness.emitDownload(bSecond);
      bSecond.finish();
      await Promise.resolve();
      expect(fs.existsSync(bSecond.savedPath())).toBe(true);
      expect(path.dirname(bSecond.savedPath())).toBe(bDir);

      const startEmpty = await artifacts.capture(
        harness.wc,
        { sessionId: 'session-close-empty', timeoutMs: 1_000, settleMs: 0, backgroundGrace: true },
        async () => 'ok',
      );
      expect(startEmpty).toEqual({ value: 'ok', downloads: [] });

      const emptyFirst = downloadItem('completed', { totalBytes: 32 * 1024 * 1024 });
      harness.emitDownload(emptyFirst);
      emptyFirst.finish();
      await Promise.resolve();
      const emptyDir = path.dirname(emptyFirst.savedPath());

      await evictViaOtherTab();
      expect(fs.existsSync(emptyFirst.savedPath())).toBe(false);
      expect(fs.existsSync(emptyDir)).toBe(true);

      await vi.advanceTimersByTimeAsync(1_600);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(fs.existsSync(emptyDir)).toBe(false);
      });
    } finally {
      vi.useRealTimers();
      await artifacts.dispose();
    }
  });
});
