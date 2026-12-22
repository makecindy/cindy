import { describe, expect, it, vi } from 'vitest';
import { Session, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import {
  bindSilentStopContinuationGeneration,
  type SilentStopContinuationBindingDeps,
} from '../silentStopContinuationBinding.js';

describe('silent-stop continuation generation binding (behavior on a real Session)', () => {
  const SID = 'silent-stop-binding';

  function createHarness() {
    const calls: string[] = [];
    const queued: AgentEvent[] = [];
    let releaseEvents: (() => void) | null = null;
    const noteHostTurnContinuation = vi.fn();
    const noteHostTurnContinuationFailed = vi.fn();
    const deps: SilentStopContinuationBindingDeps = {
      noteHostTurnContinuation: (sessionId, generation) => {
        calls.push('reserved');
        noteHostTurnContinuation(sessionId, generation);
      },
      noteHostTurnContinuationFailed,
    };
    const handle = {
      id: 'provider-thread',
      agentKind: 'pi',
      model: 'test-model',
      send: vi.fn(async () => {
        calls.push('send');
      }),
      abort: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      setInteractionResolver: vi.fn(),
      async *events() {
        try {
          while (true) {
            while (queued.length > 0) yield queued.shift()!;
            await new Promise<void>((resolve) => {
              releaseEvents = resolve;
            });
          }
        } finally {
          releaseEvents = null;
        }
      },
    } as unknown as AgentSessionHandle;
    const emit = (event: AgentEvent) => {
      queued.push(event);
      releaseEvents?.();
      releaseEvents = null;
    };
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => logger,
    };
    const session = new Session({
      id: SID,
      agentKind: 'pi',
      workDir: process.cwd(),
      handle,
      capabilities: {} as never,
      logger,
      turnStallMs: 0,
    });
    return {
      session,
      handle,
      emit,
      calls,
      noteHostTurnContinuation,
      noteHostTurnContinuationFailed,
      binding: bindSilentStopContinuationGeneration(SID, deps),
    };
  }

  it('hands the reserved generation to the coordinator before the provider turn starts', async () => {
    const h = createHarness();
    try {
      const result = await h.session.sendHostTurnContinuation(
        { type: 'user', content: 'continue' },
        { ...h.binding.sendOpts },
      );
      expect(result.accepted).toBe(true);
      expect(h.calls).toEqual(['reserved', 'send']);
      expect(h.noteHostTurnContinuation).toHaveBeenCalledWith(SID, 1);
      expect(h.session.getTurnGeneration()).toBe(1);
    } finally {
      h.emit({ type: 'status', data: { isRunning: false }, source: 'pi' } as AgentEvent);
      h.emit({ type: 'done', data: {}, source: 'pi' } as AgentEvent);
      await h.session.close().catch(() => {});
    }
  });

  it('restores the binding through rollbackBinding when the provider rejects the send', async () => {
    const h = createHarness();
    h.handle.send = vi.fn(async () => {
      throw new Error('provider rejected');
    });
    try {
      await expect(
        h.session.sendHostTurnContinuation({ type: 'user', content: 'continue' }, { ...h.binding.sendOpts }),
      ).rejects.toThrow('provider rejected');

      expect(h.calls).toContain('reserved');
      expect(h.noteHostTurnContinuation).toHaveBeenCalledWith(SID, 1);
      expect(h.session.getTurnGeneration()).toBe(0);

      h.binding.rollbackBinding();
      expect(h.noteHostTurnContinuationFailed).toHaveBeenCalledWith(SID, 1);
    } finally {
      await h.session.close().catch(() => {});
    }
  });

  it('keeps rollbackBinding a no-op when the send was cancelled before reservation', async () => {
    const h = createHarness();
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await h.session.sendHostTurnContinuation(
        { type: 'user', content: 'continue' },
        { ...h.binding.sendOpts, signal: controller.signal },
      );
      expect(result.accepted).toBe(false);
      expect(h.calls).not.toContain('reserved');
      expect(h.noteHostTurnContinuation).not.toHaveBeenCalled();
      h.binding.rollbackBinding();
      expect(h.noteHostTurnContinuationFailed).not.toHaveBeenCalled();
    } finally {
      await h.session.close().catch(() => {});
    }
  });
});
