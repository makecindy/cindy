import { describe, expect, it, vi } from 'vitest';

import { formatPiRunExit } from '../run-exit-message.js';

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
  const emitClose: PiCloseHandler = info => closeHandler?.(info);
  return { transport, emitLine, emitOversized, emitClose, drain, written };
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

it('reports an observed SIGTERM without inferring why the process received it', () => {
  const { transport, emitLine, emitClose } = makeFakeTransport();
  const { onExit } = makeProc({ transport });
  emitLine(JSON.stringify({ type: 'agent_start' }));
  emitLine(JSON.stringify({ type: 'tool_execution_start', toolName: 'fixture', toolCallId: 'tool-a' }));
  emitClose({ code: null, signal: 'SIGTERM', reason: 'test termination' });

  expect(onExit).toHaveBeenCalledTimes(1);
  const message = formatPiRunExit(onExit.mock.calls[0]![0]);
  expect(message).toContain('received a termination signal');
  expect(message).toContain('signal=SIGTERM');
  expect(message).toContain('execution outcome unknown');
  expect(message).not.toMatch(/system restart|Exit cause unknown/);
});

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
});
