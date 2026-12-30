import { describe, expect, it, vi } from 'vitest';

import {
  PI_RPC_OVERSIZED_FRAME_ERROR,
  PiRpcProcess,
  PiRpcRequestTimeoutError,
  type PiRpcSpawnOptions,
} from '../rpc-client.js';
import type { PiTransport, PiLineHandler, PiCloseHandler, PiOversizedFrameHandler } from '../transport.js';

function makeFakeTransport() {
  const written: Array<{ line: string; resolve: () => void; reject: (e: Error) => void }> = [];
  let lineHandler: PiLineHandler | undefined;
  let closeHandler: PiCloseHandler | undefined;
  let oversizedHandler: PiOversizedFrameHandler | undefined;
  const transport = {
    writeLine: vi.fn((line: string) => {
      return new Promise<void>((resolve, reject) => {
        written.push({ line, resolve, reject });
      });
    }),
    onLine: vi.fn((h: PiLineHandler) => { lineHandler = h; return () => { lineHandler = undefined; }; }),
    onClose: vi.fn((h: PiCloseHandler) => { closeHandler = h; return () => { closeHandler = undefined; }; }),
    onOversizedFrame: vi.fn((h: PiOversizedFrameHandler) => { oversizedHandler = h; return () => { oversizedHandler = undefined; }; }),
    onStderr: vi.fn(() => () => undefined),
    close: vi.fn(async () => { closeHandler?.({ code: 0, signal: null, reason: 'test close' }); }),
    isClosed: vi.fn(() => false),
    get pid() { return 1234; },
  } satisfies PiTransport;
  const emitLine = (line: string) => lineHandler?.(line);
  const emitOversized = () => oversizedHandler?.();
  const drain = () => {
    for (const w of written.splice(0)) w.resolve();
  };
  return { transport, emitLine, emitOversized, drain, written };
}

function makeProc(overrides: Partial<PiRpcSpawnOptions> = {}) {
  const logger = {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
    child: () => logger,
  };
  const onEvent = vi.fn();
  const onExit = vi.fn();
  const proc = new PiRpcProcess({
    transport: undefined as never,
    logger,
    onEvent,
    onExit,
    ...overrides,
  });
  return { proc, logger, onEvent, onExit };
}

describe('PiRpcProcess response envelope validation', () => {
  it('resolves a well-formed response (success boolean + matching command)', async () => {
    const { transport, emitLine } = makeFakeTransport();
    const { proc } = makeProc({ transport });

    const p = proc.request({ type: 'get_state' });
    const sent = transport.writeLine.mock.calls[0][0] as string;
    const sentFrame = JSON.parse(sent) as { id: string; type: string };
    emitLine(JSON.stringify({
      type: 'response', id: sentFrame.id, command: 'get_state', success: true,
      data: { sessionFile: '/sessions/abc.jsonl' },
    }));

    const resp = await p;
    expect(resp.success).toBe(true);
    expect(resp.data).toMatchObject({ sessionFile: '/sessions/abc.jsonl' });
  });

  it('rejects when success is not a boolean (round 40-w4-t4 CRITICAL)', async () => {
    const { transport, emitLine } = makeFakeTransport();
    const { proc } = makeProc({ transport });

    const p = proc.request({ type: 'get_state' });
    const sentFrame = JSON.parse(transport.writeLine.mock.calls[0][0] as string) as { id: string };
    emitLine(JSON.stringify({
      type: 'response', id: sentFrame.id, command: 'get_state', success: 'yes',
      data: { sessionFile: '/sessions/abc.jsonl' },
    }));

    await expect(p).rejects.toThrow(/missing boolean success/);
  });

  it('rejects when response command mismatches pending request (round 40-w4-t4 CRITICAL)', async () => {
    const { transport, emitLine } = makeFakeTransport();
    const { proc } = makeProc({ transport });

    const p = proc.request({ type: 'get_state' });
    const sentFrame = JSON.parse(transport.writeLine.mock.calls[0][0] as string) as { id: string };
    emitLine(JSON.stringify({
      type: 'response', id: sentFrame.id, command: 'prompt', success: true, data: {},
    }));

    await expect(p).rejects.toThrow(/command mismatch/);
  });

  it('still resolves success:false (caller decides) — but envelope is intact', async () => {
    const { transport, emitLine } = makeFakeTransport();
    const { proc } = makeProc({ transport });

    const p = proc.request({ type: 'prompt' });
    const sentFrame = JSON.parse(transport.writeLine.mock.calls[0][0] as string) as { id: string };
    emitLine(JSON.stringify({
      type: 'response', id: sentFrame.id, command: 'prompt', success: false, error: 'session load failed',
    }));

    const resp = await p;
    expect(resp.success).toBe(false);
    expect(resp.error).toBe('session load failed');
  });

  it('reports request timeouts with a stable command-aware error', async () => {
    vi.useFakeTimers();
    try {
      const { transport } = makeFakeTransport();
      const { proc } = makeProc({ transport });

      const pending = proc.request({ type: 'prompt' }, { timeoutMs: 75_000 });
      const rejected = expect(pending).rejects.toEqual(expect.objectContaining({
        name: 'PiRpcRequestTimeoutError',
        code: 'PI_RPC_TIMEOUT',
        commandType: 'prompt',
        timeoutMs: 75_000,
      } satisfies Partial<PiRpcRequestTimeoutError>));
      await vi.advanceTimersByTimeAsync(75_000);

      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a startup resume response after 31.3 seconds within its absolute budget', async () => {
    vi.useFakeTimers();
    try {
      const { transport, emitLine, written } = makeFakeTransport();
      const { proc } = makeProc({ transport });
      const pending = proc.request({ type: 'switch_session' }, { timeoutMs: 60_000 });
      const sentFrame = JSON.parse(written[0]!.line) as { id: string };

      await vi.advanceTimersByTimeAsync(31_300);
      emitLine(JSON.stringify({
        type: 'response', id: sentFrame.id, command: 'switch_session', success: true,
      }));

      await expect(pending).resolves.toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out startup resume at 60 seconds and discards a late success', async () => {
    vi.useFakeTimers();
    try {
      const { transport, emitLine, written } = makeFakeTransport();
      const { proc, logger } = makeProc({ transport });
      const pending = proc.request({ type: 'switch_session' }, { timeoutMs: 60_000 });
      const sentFrame = JSON.parse(written[0]!.line) as { id: string };
      const rejected = expect(pending).rejects.toEqual(expect.objectContaining({
        name: 'PiRpcRequestTimeoutError',
        code: 'PI_RPC_TIMEOUT',
        commandType: 'switch_session',
        timeoutMs: 60_000,
      } satisfies Partial<PiRpcRequestTimeoutError>));

      await vi.advanceTimersByTimeAsync(60_000);
      await rejected;
      emitLine(JSON.stringify({
        type: 'response', id: sentFrame.id, command: 'switch_session', success: true,
      }));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('unmatched response'), expect.anything(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the default timeout for ordinary RPC requests at 30 seconds', async () => {
    vi.useFakeTimers();
    try {
      const { transport } = makeFakeTransport();
      const { proc } = makeProc({ transport });
      const pending = proc.request({ type: 'get_state' });
      const rejected = expect(pending).rejects.toEqual(expect.objectContaining({
        name: 'PiRpcRequestTimeoutError',
        code: 'PI_RPC_TIMEOUT',
        commandType: 'get_state',
        timeoutMs: 30_000,
      } satisfies Partial<PiRpcRequestTimeoutError>));

      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes a request idle timeout on matching progress events', async () => {
    vi.useFakeTimers();
    try {
      const { transport, emitLine, written } = makeFakeTransport();
      const { proc } = makeProc({ transport });
      const pending = proc.request(
        { type: 'prompt' },
        {
          timeoutMs: 100,
          refreshTimeoutOnEvent: (event) => event.type === 'compaction_start',
        },
      );
      const sentFrame = JSON.parse(written[0]!.line) as { id: string };

      await vi.advanceTimersByTimeAsync(90);
      emitLine(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }));
      await vi.advanceTimersByTimeAsync(90);
      emitLine(JSON.stringify({
        type: 'response',
        id: sentFrame.id,
        command: 'prompt',
        success: true,
      }));

      await expect(pending).resolves.toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('unmatched response (late/wrong id) is dropped with a warn, not resolved', async () => {
    const { transport, emitLine } = makeFakeTransport();
    const { proc, logger } = makeProc({ transport });

    const p = proc.request({ type: 'get_state' });
    emitLine(JSON.stringify({
      type: 'response', id: 'c999', command: 'get_state', success: true, data: {},
    }));

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unmatched response'), expect.anything());
    await proc.close();
    await expect(p).rejects.toThrow(/pi process exited/);
  });
});

describe('PiRpcProcess close semantics (bridge-disconnect vs explicit close)', () => {
  it('still kills the remote session when the bridge closed first (onClose)', async () => {
    const killRemoteSession = vi.fn(async () => {});
    const { transport } = makeFakeTransport();
    const { proc } = makeProc({ transport });
    (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;

    const closeHandler = (transport.onClose as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as (info: { code: number | null; signal: string | null }) => void;
    closeHandler({ code: null, signal: null });
    expect(proc.isClosed).toBe(true);

    await proc.close();
    expect(killRemoteSession).toHaveBeenCalledTimes(1);

    await proc.close();
    expect(killRemoteSession).toHaveBeenCalledTimes(1);
  });

  it('retries transport shutdown after an unconfirmed local close', async () => {
    const { transport } = makeFakeTransport();
    const transportClose = vi.mocked(transport.close);
    transportClose
      .mockRejectedValueOnce(new Error('pi process did not confirm exit after SIGKILL'))
      .mockResolvedValueOnce(undefined);
    const { proc } = makeProc({ transport });

    await expect(proc.close()).rejects.toThrow(/did not confirm exit after SIGKILL/);
    await expect(proc.close()).resolves.toBeUndefined();

    expect(transportClose).toHaveBeenCalledTimes(2);
  });

  it('retries remote termination after a failed close instead of reporting false success', async () => {
    const killRemoteSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('relay offline'))
      .mockResolvedValueOnce(undefined);
    const { transport } = makeFakeTransport();
    const { proc } = makeProc({ transport });
    (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;

    await expect(proc.close()).rejects.toThrow(/remote daemon session may still be running/);
    await expect(proc.close()).resolves.toBeUndefined();

    expect(killRemoteSession).toHaveBeenCalledTimes(2);
  });

  it('fails a pending get_entries immediately when the transport drops an oversized frame', async () => {
    const { transport, emitOversized, drain } = makeFakeTransport();
    const { proc } = makeProc({ transport });
    const pending = proc.request({ type: 'get_entries' });
    drain();
    emitOversized();
    await expect(pending).resolves.toMatchObject({
      success: false,
      command: 'get_entries',
      error: PI_RPC_OVERSIZED_FRAME_ERROR,
    });
  });

  it('fails a pending get_tree immediately when the transport drops an oversized frame', async () => {
    const { transport, emitOversized, drain } = makeFakeTransport();
    const { proc } = makeProc({ transport });
    const pending = proc.request({ type: 'get_tree' });
    drain();
    emitOversized();
    await expect(pending).resolves.toMatchObject({
      success: false,
      command: 'get_tree',
      error: PI_RPC_OVERSIZED_FRAME_ERROR,
    });
  });

  it('does not fail a lone pending steer when an oversized event frame is dropped', async () => {
    const { transport, emitLine, emitOversized, drain } = makeFakeTransport();
    const { proc } = makeProc({ transport });
    const pending = proc.request({ type: 'steer', message: 'keep going' });
    drain();
    emitOversized();
    const sentFrame = JSON.parse(transport.writeLine.mock.calls[0][0] as string) as { id: string };
    emitLine(JSON.stringify({
      type: 'response', id: sentFrame.id, command: 'steer', success: true,
    }));
    await expect(pending).resolves.toMatchObject({
      success: true,
      command: 'steer',
    });
  });

  it('rejects pending prompt immediately during a hanging killRemoteSession, stops progress refreshes, and keeps deduplicating close without timing out', async () => {
    vi.useFakeTimers();
    try {
      const { transport, emitLine } = makeFakeTransport();
      const closeSpy = vi.fn(async () => {});
      transport.close = closeSpy;
      let resolveKill!: () => void;
      const killRemoteSession = vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveKill = resolve; }));
      (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;
      const { proc, onExit } = makeProc({ transport });

      const observed: {
        pending: { ok: true } | { ok: false; err: unknown } | null;
        close: { status: 'resolved' } | { status: 'rejected'; err: unknown } | null;
      } = { pending: null, close: null };
      const pending = proc.request(
        { type: 'prompt' },
        {
          timeoutMs: 600_000,
          refreshTimeoutOnEvent: (event) => event.type === 'compaction_start',
        },
      );
      void pending.then(
        () => { observed.pending = { ok: true }; },
        (err: unknown) => { observed.pending = { ok: false, err }; },
      );

      const closePromise = proc.close();
      void closePromise.then(
        () => { observed.close = { status: 'resolved' }; },
        (err: unknown) => { observed.close = { status: 'rejected', err }; },
      );
      expect(killRemoteSession).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(observed.pending).not.toBeNull();
      expect(observed.pending).toMatchObject({ ok: false });
      if (observed.pending && !observed.pending.ok) {
        expect(String(observed.pending.err)).toMatch(/pi RPC transport is closed/);
      }
      expect(onExit).not.toHaveBeenCalled();

      emitLine(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }));
      await expect(proc.request({ type: 'get_state' })).rejects.toThrow(/pi RPC transport is closed/);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(observed.close).toBeNull();
      expect(closeSpy).not.toHaveBeenCalled();

      const secondClose = proc.close();
      expect(secondClose).toBe(closePromise);
      expect(killRemoteSession).toHaveBeenCalledTimes(1);

      resolveKill();
      await expect(closePromise).resolves.toBeUndefined();
      await expect(secondClose).resolves.toBeUndefined();
      expect(observed.close).toEqual({ status: 'resolved' });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(killRemoteSession).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('converts synchronous killRemoteSession throw into killError, closes local transport, and allows retry', async () => {
    const { transport } = makeFakeTransport();
    const closeSpy = vi.fn(async () => {});
    transport.close = closeSpy;
    const killRemoteSession = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => { throw new Error('sync bridge failure'); })
      .mockResolvedValueOnce(undefined);
    (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;
    const { proc } = makeProc({ transport });

    const pending = proc.request({ type: 'get_state' });
    await expect(proc.close()).rejects.toThrow(/sync bridge failure.*remote daemon session may still be running/);
    await expect(pending).rejects.toThrow(/pi RPC transport is closed/);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(killRemoteSession).toHaveBeenCalledTimes(1);

    await expect(proc.close()).resolves.toBeUndefined();
    expect(killRemoteSession).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects pending requests when transport.close resolves without onClose and caps late onExit to once', async () => {
    vi.useFakeTimers();
    try {
      const { transport } = makeFakeTransport();
      transport.close = vi.fn(async () => {});
      const { proc, onExit } = makeProc({ transport });
      const closeHandler = (transport.onClose as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as (
        info: { code: number | null; signal: NodeJS.Signals | null; reason: string },
      ) => void;

      let settleCount = 0;
      const pending = proc.request({ type: 'get_state' }, { timeoutMs: 60_000 });
      void pending.then(
        () => { settleCount += 1; },
        () => { settleCount += 1; },
      );

      await expect(proc.close()).resolves.toBeUndefined();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(settleCount).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(onExit).not.toHaveBeenCalled();

      closeHandler({ code: 0, signal: null, reason: 'late close 1' });
      closeHandler({ code: 0, signal: null, reason: 'late close 2' });
      expect(settleCount).toBe(1);
      expect(onExit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles pending requests before killRemoteSession rejects, deduplicates concurrent close, retries on third close, and warns on late response', async () => {
    const { transport, emitLine } = makeFakeTransport();
    let rejectKill!: (err: Error) => void;
    const killRemoteSession = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectKill = reject; }))
      .mockResolvedValueOnce(undefined);
    (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;
    const { proc, logger } = makeProc({ transport });

    const p1 = proc.request({ type: 'get_state' });
    const p2 = proc.request({ type: 'prompt' });
    const id1 = (JSON.parse(transport.writeLine.mock.calls[0][0] as string) as { id: string }).id;
    const id2 = (JSON.parse(transport.writeLine.mock.calls[1][0] as string) as { id: string }).id;

    let count1 = 0;
    let count2 = 0;
    void p1.then(() => { count1 += 1; }, () => { count1 += 1; });
    void p2.then(() => { count2 += 1; }, () => { count2 += 1; });

    const c1 = proc.close();
    const c2 = proc.close();
    expect(c1).toBe(c2);
    expect(killRemoteSession).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(count1).toBe(1);
    expect(count2).toBe(1);

    rejectKill(new Error('relay offline'));
    const [r1, r2] = await Promise.allSettled([c1, c2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    if (r1.status === 'rejected') expect(String(r1.reason)).toMatch(/remote daemon session may still be running/);
    if (r2.status === 'rejected') expect(String(r2.reason)).toMatch(/remote daemon session may still be running/);

    await expect(proc.close()).resolves.toBeUndefined();
    expect(killRemoteSession).toHaveBeenCalledTimes(2);

    emitLine(JSON.stringify({ type: 'response', id: id1, command: 'get_state', success: true, data: {} }));
    emitLine(JSON.stringify({ type: 'response', id: id2, command: 'prompt', success: true, data: {} }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unmatched response'), expect.objectContaining({ command: 'get_state' }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unmatched response'), expect.objectContaining({ command: 'prompt' }));
    expect(count1).toBe(1);
    expect(count2).toBe(1);
  });

  it('deduplicates re-entrant close triggered synchronously from local transport onExit', async () => {
    const { transport } = makeFakeTransport();
    let inner: Promise<void> | undefined;
    const { proc } = makeProc({
      transport,
      onExit: () => {
        inner = proc.close();
      },
    });
    const outer = proc.close();
    await outer;
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(inner).toBe(outer);
  });

  it('deduplicates re-entrant close triggered synchronously while killRemoteSession emits onClose', async () => {
    const { transport } = makeFakeTransport();
    let inner: Promise<void> | undefined;
    let onCloseCount = 0;
    const onExit = vi.fn(() => {
      inner = proc.close();
    });
    const { proc } = makeProc({ transport, onExit });
    const closeHandler = (
      transport.onClose as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0][0] as (info: {
      code: number | null;
      signal: NodeJS.Signals | null;
      reason: string;
    }) => void;
    const killRemoteSession = vi.fn(async () => {
      if (onCloseCount === 0) {
        onCloseCount += 1;
        closeHandler({ code: 0, signal: null, reason: 'remote close during kill' });
      }
    });
    (transport as unknown as { killRemoteSession: unknown }).killRemoteSession = killRemoteSession;

    const outer = proc.close();
    await outer;
    expect(killRemoteSession).toHaveBeenCalledTimes(1);
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(inner).toBe(outer);
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
