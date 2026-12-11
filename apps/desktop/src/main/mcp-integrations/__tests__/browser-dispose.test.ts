import { describe, expect, it, vi } from 'vitest';

import {
  stopRuntimeForQuit,
  stopRuntimeForQuitIfUsed,
  trackBrowserRuntimeUsage,
} from '../browser-dispose.js';
import type { BrowserControlRequest, BrowserControlResult } from '@cindy/browser-control-runtime';

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe('stopRuntimeForQuit', () => {
  it('sends a stop action on the quit path', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(async () => ({
      ok: true,
      action: 'stop',
      status: 200,
    }));
    const logger = fakeLogger();

    await stopRuntimeForQuit({ call }, logger);

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0]).toEqual({ action: 'stop' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('pins the active profile on the quit path', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(async () => ({
      ok: true,
      action: 'stop',
      status: 200,
    }));

    await stopRuntimeForQuit({ call }, fakeLogger(), 'Cindy-real');

    expect(call).toHaveBeenCalledWith({ action: 'stop', profile: 'Cindy-real' });
  });

  it('warns but does not throw when stop returns not-ok', async () => {
    const call = vi.fn(
      async (): Promise<BrowserControlResult> => ({
        ok: false,
        action: 'stop',
        errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        message: 'boom',
      }),
    );
    const logger = fakeLogger();

    await expect(stopRuntimeForQuit({ call }, logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('swallows a thrown error (shutdown must not stall)', async () => {
    const call = vi.fn(async (): Promise<BrowserControlResult> => {
      throw new Error('dispatch exploded');
    });
    const logger = fakeLogger();

    await expect(stopRuntimeForQuit({ call }, logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('stopRuntimeForQuitIfUsed', () => {
  it('skips the stop dispatch entirely when the runtime was never used', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(async () => ({
      ok: true,
      action: 'stop',
      status: 200,
    }));
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('never used this session'),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stops normally when the runtime saw traffic this session', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: true, action: req.action, status: 200 }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0]).toEqual({ action: 'stop' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not count a rejected call as usage — service liveness unproven', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(async () => {
      throw new Error('dispatch exploded');
    });
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await expect(tracked.call({ action: 'status' })).rejects.toThrow('dispatch exploded');
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('counts an ok:false WITH http status as usage — the service answered, it is up (review)', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: false, action: req.action, status: 500 }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0]).toEqual({ action: 'stop' });
  });

  it('does not count an ok:false WITHOUT status as usage — thrown boots have no http reply', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: false, action: req.action, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE', message: 'disabled' }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('beginQuiescence blocks NEW non-stop calls with a RESOLVED ok:false result (review ×2)', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: true, action: req.action, status: 200 }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });

    tracked.beginQuiescence();

    const res = await tracked.call({ action: 'status' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('BROWSER_RUNTIME_UNAVAILABLE');
    expect(tracked.everCalled()).toBe(false);
    expect(call).not.toHaveBeenCalled();
    await tracked.call({ action: 'stop' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('does not count a stop dispatch as usage — teardown is not traffic', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: true, action: req.action, status: 200 }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'stop' });
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('a successful stop RESETS usage — use → backend-switch stop → quit skips (review P1)', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: true, action: req.action, status: 200, data: req.action === 'stop' ? { stopped: true } : undefined }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    expect(tracked.everCalled()).toBe(true);
    await tracked.call({ action: 'stop' });
    expect(tracked.everCalled()).toBe(false);
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('a failed stop does NOT reset usage — service may still be up, quit stop stays', async () => {
    let stopCount = 0;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => {
        if (req.action !== 'stop') return { ok: true, action: req.action, status: 200 };
        stopCount += 1;
        return stopCount === 1
          ? { ok: false, action: req.action, status: 500, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', message: 'busy' }
          : { ok: true, action: req.action, status: 200 };
      },
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    await tracked.call({ action: 'stop' });
    expect(tracked.everCalled()).toBe(true);
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call.mock.calls.map(([req]) => req.action)).toEqual(['status', 'stop', 'stop']);
  });

  it('a pre-stop call settling AFTER a successful stop does not re-mark usage (review ×2)', async () => {
    let resolveSlow!: (r: BrowserControlResult) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>((req) =>
      req.action === 'stop'
        ? Promise.resolve({ ok: true, action: req.action, status: 200, data: { stopped: true } })
        : new Promise((resolve) => {
            resolveSlow = resolve;
          }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    const slow = tracked.call({ action: 'snapshot' });
    await tracked.call({ action: 'stop' });
    resolveSlow({ ok: true, action: 'snapshot', status: 200 });
    await slow;
    expect(tracked.everCalled()).toBe(false);

    await stopRuntimeForQuitIfUsed(tracked, logger);
    expect(call.mock.calls.map(([req]) => req.action)).toEqual(['snapshot', 'stop']);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('quit waits for an in-flight backend-switch stop, then skips its own stop (review)', async () => {
    let resolveStop!: (r: BrowserControlResult) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>((req) =>
      req.action === 'stop'
        ? new Promise((resolve) => {
            resolveStop = resolve;
          })
        : Promise.resolve({ ok: true, action: req.action, status: 200 }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    const switchStop = tracked.call({ action: 'stop' });
    const quit = stopRuntimeForQuitIfUsed(tracked, logger);
    resolveStop({ ok: true, action: 'stop', status: 200, data: { stopped: true } });
    await switchStop;
    await quit;

    expect(call.mock.calls.map(([req]) => req.action)).toEqual(['status', 'stop']);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });

  it('a call admitted AFTER a pending stop re-marks usage once it answers (review P1)', async () => {
    let resolveStop!: (r: BrowserControlResult) => void;
    let resolveStart!: (r: BrowserControlResult) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>((req) => {
      if (req.action === 'stop' && !resolveStop) {
        return new Promise((resolve) => {
          resolveStop = resolve;
        });
      }
      if (req.action === 'start') {
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve({ ok: true, action: req.action, status: 200 });
    });
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    const pendingStop = tracked.call({ action: 'stop' });
    const lateStart = tracked.call({ action: 'start' });
    resolveStop({ ok: true, action: 'stop', status: 200, data: { stopped: true } });
    await pendingStop;
    resolveStart({ ok: true, action: 'start', status: 200 });
    await lateStart;
    expect(tracked.everCalled()).toBe(true);

    await stopRuntimeForQuitIfUsed(tracked, logger);
    expect(call.mock.calls.map(([req]) => req.action)).toEqual(['stop', 'start', 'stop']);
  });

  it('a NO-OP stop (stopped:false) does not invalidate a racing cold start (review P1)', async () => {
    let resolveStart!: (r: BrowserControlResult) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>((req) => {
      if (req.action === 'start') {
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve(
        req.action === 'stop'
          ? { ok: true, action: req.action, status: 200, data: { stopped: false } }
          : { ok: true, action: req.action, status: 200 },
      );
    });
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    const coldStart = tracked.call({ action: 'start' });
    await tracked.call({ action: 'stop' });
    resolveStart({ ok: true, action: 'start', status: 200 });
    await coldStart;
    expect(tracked.everCalled()).toBe(true);

    await stopRuntimeForQuitIfUsed(tracked, logger);
    expect(call.mock.calls.map(([req]) => req.action)).toEqual(['start', 'stop', 'stop']);
  });

  it('usage flips back on when non-stop traffic resumes after a successful stop', async () => {
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: true, action: req.action, status: 200, data: req.action === 'stop' ? { stopped: true } : undefined }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    await tracked.call({ action: 'status' });
    await tracked.call({ action: 'stop' });
    await tracked.call({ action: 'start' });
    await stopRuntimeForQuitIfUsed(tracked, logger);

    expect(call.mock.calls.map(([r]) => r.action)).toEqual(['status', 'stop', 'start', 'stop']);
  });
});

describe('stopRuntimeForQuitIfUsed — quit racing an in-flight first call (review P1)', () => {
  it('waits for a still-booting call; success → stop dispatched', async () => {
    let resolveFirst!: (r: BrowserControlResult) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>((req) =>
      req.action === 'stop'
        ? Promise.resolve({ ok: true, action: req.action, status: 200 })
        : new Promise((resolve) => {
            resolveFirst = resolve;
          }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    void tracked.call({ action: 'start' });
    const quit = stopRuntimeForQuitIfUsed(tracked, logger);
    resolveFirst({ ok: true, action: 'start', status: 200 });
    await quit;

    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0]).toEqual({ action: 'stop' });
  });

  it('waits for a still-booting call; failure → skip (service liveness unproven)', async () => {
    let rejectFirst!: (err: Error) => void;
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    const tracked = trackBrowserRuntimeUsage({ call });
    const logger = fakeLogger();

    void tracked.call({ action: 'start' }).catch(() => undefined);
    const quit = stopRuntimeForQuitIfUsed(tracked, logger);
    rejectFirst(new Error('boot exploded'));
    await quit;

    expect(call).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('never used this session'));
  });
});
