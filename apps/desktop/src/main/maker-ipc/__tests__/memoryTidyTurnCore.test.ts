import type { AgentEvent, Maker } from '@cindy/maker-core';
import { expect, it, vi } from 'vitest';
import { executeGlobalTidyPrompt } from '../memoryTidyTurnCore.js';

async function start() {
  const sent = Promise.withResolvers<void>();
  let listener: ((event: AgentEvent) => void) | undefined;
  const session = {
    id: 'tidy',
    onEvent(fn: typeof listener) {
      listener = fn;
      return () => { listener = undefined; };
    },
    send: async () => {
      sent.resolve();
      return { accepted: true };
    },
  };
  const closeSession = vi.fn(async () => {});
  const archive = vi.fn(async () => {});
  const result = executeGlobalTidyPrompt({
    getMaker: () => ({ createSession: async () => session, closeSession }) as unknown as Maker,
    resolveRoutes: async () => [{ agentKind: 'claude-code', model: 'fixture' }],
    hide: async () => {}, archive, warn: vi.fn(), assertCleanupCurrent: vi.fn(),
  }, { workingDir: '.', prompt: 'tidy', extraDirs: [], writableDirs: [] });
  await sent.promise;
  return { result, closeSession, archive, emit: (event: AgentEvent) => listener?.(event) };
}

it.each(['done', 'error'])('waits past continuation boundaries until %s', async type => {
  const h = await start();
  for (const turnContinuationId of [0, 1]) {
    h.emit({ type: 'done', turnContinuationId, data: {} });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.archive).not.toHaveBeenCalled();
  }
  h.emit({ type: 'text', data: { text: 'complete', isFinal: true } });
  if (type === 'error') h.emit({ type: 'error', data: { isTerminal: true, message: 'failed' } });
  else h.emit({ type: 'done', data: {} });
  expect(await h.result).toEqual({ sessionId: 'tidy', ok: type === 'done', output: type === 'done' ? 'complete' : 'failed' });
  expect(h.closeSession).toHaveBeenCalledOnce();
  expect(h.archive).toHaveBeenCalledOnce();
});

it.each(['normal', 'children finished', 'error', 'cancelled'])('preserves terminal handling for %s', async phase => {
  const h = await start();
  if (phase === 'children finished') h.emit({ type: 'text', data: { isFinal: true, text: 'summary' } });
  if (phase === 'error') h.emit({ type: 'error', data: { isTerminal: true, message: 'failed' } });
  else h.emit({ type: 'done', data: phase === 'cancelled' ? { status: 'cancelled' } : {} });
  expect(await h.result).toEqual({
    sessionId: 'tidy', ok: phase !== 'error',
    output: phase === 'error' ? 'failed' : phase === 'children finished' ? 'summary' : '',
  });
  expect(h.closeSession).toHaveBeenCalledOnce();
  expect(h.archive).toHaveBeenCalledOnce();
});

it('waits for background continuation after retrying the next candidate', async () => {
  const limit = '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model'
    + `\nresetAtMs=${Date.now() + 3_600_000}`;
  const sent = Promise.withResolvers<void>();
  let listener: ((event: AgentEvent) => void) | undefined;
  const session = {
    id: 'tidy',
    onEvent(fn: typeof listener) {
      listener = fn;
      return () => { listener = undefined; };
    },
    send: async () => {
      sent.resolve();
      return { accepted: true };
    },
  };
  const closeSession = vi.fn(async () => {});
  const archive = vi.fn(async () => {});
  const warn = vi.fn();
  const createSession = vi.fn(async (options: { model?: string }) => {
    if (options.model === 'limited') throw new Error(limit);
    return session;
  });
  const result = executeGlobalTidyPrompt({
    getMaker: () => ({ createSession, closeSession }) as unknown as Maker,
    resolveRoutes: async () => [
      { agentKind: 'claude-code', model: 'limited' },
      { agentKind: 'codex', model: 'fallback' },
    ],
    hide: async () => {}, archive, warn, assertCleanupCurrent: vi.fn(),
  }, { workingDir: '.', prompt: 'tidy', extraDirs: [], writableDirs: [] });
  await sent.promise;
  expect(createSession).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledOnce();
  for (const turnContinuationId of [0, 1]) {
    listener?.({ type: 'done', turnContinuationId, data: {} });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closeSession).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  }
  listener?.({ type: 'text', data: { text: 'fallback complete', isFinal: true } });
  listener?.({ type: 'done', data: {} });
  expect(await result).toEqual({ sessionId: 'tidy', ok: true, output: 'fallback complete' });
  expect(closeSession).toHaveBeenCalledOnce();
  expect(archive).toHaveBeenCalledOnce();
});
