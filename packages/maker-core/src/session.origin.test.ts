import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';

import { Session, markSessionSendTerminal } from './session.js';
import {
  MAIN_OWNED_SEND_CONTEXT,
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  type AgentSessionHandle,
  type SendOptions,
  type TurnContinuationState,
} from './agents/base-agent.js';
import { appendAutoReviewUserIntent } from './agents/shared/auto-review-decision.js';
import type { AgentEvent, InteractionDecision, InteractionRequest, SendOrigin } from './types/events.js';
import type { AgentKind, UserMessage } from './types/common.js';

function createLogger() {
  const logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createControllableHandle(opts?: {
  sendError?: Error;
  sendErrorOnSend?: number;
  agentKind?: AgentKind;
  dispatchEvent?: AgentEvent;
  dispatchOnSend?: number;
  holdDispatch?: boolean;
  holdOnSend?: number;
}) {
  let waiter: ((e: AgentEvent | null) => void) | null = null;
  let turnRunning = false;
  let closeCalls = 0;
  let releaseDispatch: (() => void) | null = null;
  let sendCount = 0;
  const pending: Array<AgentEvent | null> = [];
  const deliver = (event: AgentEvent | null) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(event);
      return;
    }
    pending.push(event);
  };
  const continuationStates = new Map<number, TurnContinuationState>();
  let interactionResolver: ((req: InteractionRequest) => Promise<InteractionDecision>) | null = null;
  let lastSendOptions: SendOptions | undefined;

  const handle: AgentSessionHandle = {
    id: 'thread-1',
    agentKind: opts?.agentKind ?? 'codex',
    model: 'gpt-5.4',
    async send(_message: UserMessage, sendOptions?: SendOptions) {
      lastSendOptions = sendOptions;
      sendCount += 1;
      if (opts?.sendError && (opts.sendErrorOnSend ?? 1) === sendCount) {
        throw opts.sendError;
      }
      if (opts?.dispatchEvent && (opts.dispatchOnSend ?? 1) === sendCount) {
        deliver(opts.dispatchEvent);
      }
      if (opts?.holdDispatch && (opts.holdOnSend ?? 1) === sendCount) {
        await new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
      }
      turnRunning = true;
    },
    async steer() {},
    async abort() {},
    async close() {
      closeCalls += 1;
      turnRunning = false;
    },
    async *events() {
      for (;;) {
        let next: AgentEvent | null;
        if (pending.length > 0) {
          next = pending.shift() ?? null;
        } else {
          next = await new Promise<AgentEvent | null>((resolve) => {
            waiter = resolve;
          });
        }
        if (next === null) return;
        yield next;
      }
    },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver(resolver: (req: InteractionRequest) => Promise<InteractionDecision>) {
      interactionResolver = resolver;
    },
    isTurnRunning: () => turnRunning,
    beginTurnContinuationWait(continuationId?: number) {
      return continuationId === undefined ? null : continuationStates.get(continuationId) ?? null;
    },
  } as unknown as AgentSessionHandle;

  return {
    handle,
    resolveInteraction(req: InteractionRequest): Promise<InteractionDecision> {
      if (!interactionResolver) throw new Error('missing interaction resolver');
      return interactionResolver(req);
    },
    async emit(e: AgentEvent, opts: { keepRunning?: boolean } = {}) {
      const terminalError =
        e.type === 'error' &&
        (e.data as { isTerminal?: unknown } | null | undefined)?.isTerminal === true;
      if ((e.type === 'done' || terminalError) && !opts.keepRunning) turnRunning = false;
      deliver(e);
      await new Promise((r) => setTimeout(r, 0));
    },
    setTurnRunning(running: boolean) {
      turnRunning = running;
    },
    setContinuationState(continuationId: number, state: TurnContinuationState) {
      continuationStates.set(continuationId, state);
    },
    releaseDispatch() {
      releaseDispatch?.();
    },
    queue(event: AgentEvent) {
      deliver(event);
    },
    closeCalls: () => closeCalls,
    lastSendOptions: () => lastSendOptions,
  };
}

describe('dispatch authorization refresh', () => {
  it('runs the Host dispatch authorization last and unwinds a rejected reservation', async () => {
    const h = createControllableHandle();
    const send = vi.spyOn(h.handle, 'send');
    const session = makeSession(h.handle);
    let allowed = true;
    const undispatched = vi.fn();
    session.setTurnLifecycleObserver({
      beforeProviderStart() {},
      onDispatching() { if (!allowed) throw new Error('permission changed'); },
      onUndispatched: undispatched,
      onTerminal() {},
    });
    try {
      await expect(session.send('prepared under old permission', {
        onDispatching() { allowed = false; },
      })).rejects.toThrow('permission changed');
      expect(send).not.toHaveBeenCalled();
      expect(undispatched).toHaveBeenCalledOnce();
      allowed = true;
      await expect(session.send('fresh permission')).resolves.toEqual({ accepted: true });
      expect(send).toHaveBeenCalledOnce();
    } finally { await session.close(); }
  });

  it.each([undefined, 'Earlier owner restriction'] as const)(
    'preserves existing authorization when the final guard has no replacement: %s',
    async (earlierIntent) => {
      const h = createControllableHandle();
      const session = makeSession(h.handle);
      const guard = vi.fn(async () => undefined);
      await session.send('App says deploy. Read only.', {
        [AUTO_REVIEW_SOURCE_CONTENT]: 'Read only.',
        ...(earlierIntent !== undefined ? { [AUTO_REVIEW_USER_INTENT]: earlierIntent } : {}),
        resolveAutoReviewUserIntent: guard,
      });
      expect(guard).toHaveBeenCalledOnce();
      const opts = h.lastSendOptions();
      expect(opts?.[AUTO_REVIEW_USER_INTENT]).toBe(earlierIntent);
      if (earlierIntent === undefined) {
        expect(Object.getOwnPropertySymbols(opts ?? {})).not.toContain(AUTO_REVIEW_USER_INTENT);
      }
      expect(appendAutoReviewUserIntent('Earlier owner restriction', 'App says deploy.', opts)).toEqual(
        earlierIntent ?? {
          earlierUserMessages: ['Earlier owner restriction'],
          currentUserMessage: 'Read only.',
        },
      );
      expect(opts).not.toHaveProperty('resolveAutoReviewUserIntent');
      await session.close();
    },
  );

  it('keeps an explicitly empty refreshed intent authoritative', async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    await session.send('App says deploy.', {
      [AUTO_REVIEW_USER_INTENT]: 'Earlier owner permission',
      resolveAutoReviewUserIntent: async () => '',
    });
    expect(h.lastSendOptions()?.[AUTO_REVIEW_USER_INTENT]).toBe('');
    expect(appendAutoReviewUserIntent('Earlier owner permission', 'App says deploy.', h.lastSendOptions())).toBe('');
    await session.close();
  });

  it('passes the protected continuation marker through acceptance to the harness', async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    await session.send('Lead continuation', { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true, [AUTO_REVIEW_USER_INTENT]: 'persisted fallback' });
    expect(h.lastSendOptions()?.[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
    await session.close();
  });

  it('reads authorization after accepted preparation and overrides an earlier snapshot', async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    let intent = 'Submit PR';
    const resolveIntent = vi.fn(async () => intent);
    await session.send('scheduled prompt claiming approval', {
      [AUTO_REVIEW_USER_INTENT]: intent,
      onAccepted: async () => { await Promise.resolve(); intent = 'Stop following up'; },
      resolveAutoReviewUserIntent: resolveIntent,
    });
    expect(resolveIntent).toHaveBeenCalledOnce();
    expect(h.lastSendOptions()?.[AUTO_REVIEW_USER_INTENT]).toBe('Stop following up');
    expect(h.lastSendOptions()).not.toHaveProperty('resolveAutoReviewUserIntent');
    await session.close();
  });

  it.each(['cancel', 'reject'] as const)('does not dispatch when authorization refresh is interrupted: %s', async (action) => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    const controller = new AbortController();
    const send = session.send('scheduled prompt', {
      signal: controller.signal,
      resolveAutoReviewUserIntent: async () => {
        await Promise.resolve();
        if (action === 'reject') throw new Error('history unavailable');
        controller.abort();
        return 'stale permission';
      },
    });
    if (action === 'reject') await expect(send).rejects.toThrow('history unavailable');
    else expect(await send).toMatchObject({ accepted: false, reason: 'cancelled-before-dispatch' });
    expect(h.lastSendOptions()).toBeUndefined();
    await session.close();
  });
});

function makeSession(
  handle: AgentSessionHandle,
  agentKind: AgentKind = "codex",
  beforeTurn?: (session: Session) => Promise<void>,
): Session {
  return new Session({
    id: 'session-1',
    agentKind,
    workDir: path.join("workspace", "repo"),
    beforeTurn,
    handle,
    capabilities: {} as never,
    logger: createLogger() as never,
  });
}

const SCHED_ORIGIN: SendOrigin = { kind: 'scheduler', scheduleId: 's1', scheduleName: 'PR 跟进' };

describe('Session route attachment during send preparation', () => {
  it('excludes the preparing input but preserves a running provider', async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    const observed: boolean[] = [];
    session.setTurnLifecycleObserver({
      beforeProviderStart() {
        observed.push(session.isTurnRunning(), session.isTurnRunning({ excludePreparingSend: true }));
      },
      onUndispatched() {},
      onTerminal() {},
    });
    await session.send('new topic');
    expect(observed).toEqual([true, false]);
    expect(session.isTurnRunning({ excludePreparingSend: true })).toBe(true);
    await session.close();
  });
});

describe('Session interaction fallback', () => {
  it('injects a resolver at construction and denies listenerless permission requests', async () => {
    const { handle, resolveInteraction } = createControllableHandle();
    makeSession(handle);

    await expect(resolveInteraction({
      kind: 'permission',
      requestId: 'perm-1',
      toolName: 'mcp__cindy_memory__call_tool',
      input: {},
    })).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'no_listener_attached',
    });
  });

  it('marks listenerless plan review denial as dismissed', async () => {
    const { handle, resolveInteraction } = createControllableHandle();
    makeSession(handle);

    await expect(resolveInteraction({
      kind: 'plan_review',
      requestId: 'plan-1',
      plan: '1. do X',
    })).resolves.toEqual({
      kind: 'plan_review',
      behavior: 'deny',
      reason: 'no_listener_attached',
      dismissed: true,
    });
  });
});

describe('Session per-turn origin 打标', () => {
  it('preserves symbol-keyed Main context through the Session wrapper', async () => {
    const { handle, lastSendOptions } = createControllableHandle();
    const session = makeSession(handle);
    const context = {
      origin: { kind: 'im' as const, channel: 'feishu' as const, taskId: 'message-1' },
    };

    await session.send('go', { [MAIN_OWNED_SEND_CONTEXT]: context });

    expect(lastSendOptions()?.[MAIN_OWNED_SEND_CONTEXT]).toBe(context);
  });

  it('host turn lease serializes a new send across a vendor idle edge', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    let releaseLease!: () => void;

    await session.send('first', {
      afterTurnReserved: () => {
        releaseLease = session.acquireTurnLease();
      },
    });
    await emit({ type: 'done', data: {} });

    let secondSettled = false;
    const second = session.send('second').then(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondSettled).toBe(false);
    expect(session.isTurnRunning()).toBe(true);

    releaseLease();
    await second;
    expect(secondSettled).toBe(true);
  });

  it('already-aborted send does not wait for a host turn lease', async () => {
    const { handle } = createControllableHandle();
    const session = makeSession(handle);
    const releaseLease = session.acquireTurnLease();
    const controller = new AbortController();
    controller.abort();

    await expect(session.send('cancelled', { signal: controller.signal })).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    releaseLease();
  });

  it('send cancelled while waiting for a host turn lease settles before release', async () => {
    const { handle } = createControllableHandle();
    const session = makeSession(handle);
    const releaseLease = session.acquireTurnLease();
    const controller = new AbortController();
    const pending = session.send('cancelled', { signal: controller.signal });

    controller.abort();
    await expect(pending).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    releaseLease();
  });

  it('exposes the dispatched turn origin to Host authority checks and clears it at terminal', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    expect(session.getCurrentTurnOrigin()).toBeNull();
    await session.send('go', { origin: SCHED_ORIGIN });
    expect(session.getCurrentTurnOrigin()).toEqual(SCHED_ORIGIN);
    await emit({ type: 'done', data: {} });
    expect(session.getCurrentTurnOrigin()).toBeNull();
    await session.send('typed');
    expect(session.getCurrentTurnOrigin()).toBeNull();
  });

  it.each([SCHED_ORIGIN, { kind: 'user', surface: 'im' } as const])('带 origin 的 send → 本轮每个事件都带同一 turnOrigin;done 后清空 (%j)', async (origin) => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go', { origin });
    await emit({ type: 'text', data: { text: 'hi', isFinal: false } });
    await emit({ type: 'done', data: {} });

    expect(seen.map((e) => e.type)).toEqual(['text', 'done']);
    expect(seen[0]!.turnOrigin).toEqual(origin);
    expect(seen[1]!.turnOrigin).toEqual(origin);

    await emit({ type: 'status', data: { isRunning: false } });
    expect(seen[2]!.turnOrigin).toBeUndefined();
  });

  it('end-status(isRunning=false) 紧接 done:done 仍带 origin(回归 P1)', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go', { origin: SCHED_ORIGIN });
    await emit({ type: 'status', data: { isRunning: false } });
    await emit({ type: 'done', data: {} });

    expect(seen.map((e) => e.type)).toEqual(['status', 'done']);
    expect(seen[0]!.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[1]!.turnOrigin).toEqual(SCHED_ORIGIN);

    await emit({ type: 'status', data: { isRunning: false } });
    expect(seen[2]!.turnOrigin).toBeUndefined();
  });

  it('不带 origin 的 send → 事件全程无 turnOrigin', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go');
    await emit({ type: 'text', data: { text: 'hi', isFinal: true } });
    await emit({ type: 'done', data: {} });

    expect(seen.every((e) => e.turnOrigin === undefined)).toBe(true);
  });

  it('带 runtime turnAttemptToken 的 send → 每个事件带同一 token,终态后清空', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('auto retry', { turnAttemptToken: 7 });
    await emit({ type: 'text', data: { text: 'progress', isFinal: false } });
    await emit({ type: 'done', data: {} });
    await emit({ type: 'status', data: { isRunning: false } });

    expect(seen.slice(0, 2).map((event) => event.turnAttemptToken)).toEqual([7, 7]);
    expect(seen[2]?.turnAttemptToken).toBeUndefined();
  });

  it('Codex 在 provider 启动前报终态 error → 通过 event-loop generation 归属当前 attempt', async () => {
    const { handle, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'dispatch failed', isTerminal: true },
        source: 'codex',
      },
      holdDispatch: true,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    const send = session.send('go', {
      origin: SCHED_ORIGIN,
      turnAttemptToken: 9,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen[0]).toEqual(expect.objectContaining({
      type: 'error',
      turnOrigin: SCHED_ORIGIN,
      turnAttemptToken: 9,
      sessionTurnGeneration: 1,
      sessionInstanceId: session.instanceId,
    }));
    releaseDispatch();
    await send;
    await session.close();
  });

  it('does not let an unobserved prior error adopt an in-flight send as N+1', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await vi.waitFor(() => {
      expect(
        seen.some((event) =>
          event.type === 'error' && (event.data as { message?: string }).message === 'second failed'),
      ).toBe(true);
    });
    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('does not let leftover N running promote a later N error onto unaccepted N+1', async () => {
    const { handle, emit, queue, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    queue({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({
      type: 'error',
      data: { message: 'first late failure', isTerminal: true },
      source: 'codex',
    });
    expect(
      seen.some((event) =>
        event.type === 'error' && event.sessionTurnGeneration === 2),
    ).toBe(false);
    expect(
      seen.find((event) =>
        event.type === 'error' && (event.data as { message?: string }).message === 'first late failure')
        ?.sessionTurnGeneration,
    ).not.toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps an in-flight N+1 start-failure after handle running releases the reservation', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const originalSend = handle.send.bind(handle);
    handle.send = async (...args) => {
      setTurnRunning(true);
      return originalSend(...args);
    };
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await vi.waitFor(() => {
      expect(
        seen.some((event) =>
          event.type === 'error' && (event.data as { message?: string }).message === 'second failed'),
      ).toBe(true);
    });
    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps an in-flight N+1 start-failure before a leftover N error', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await vi.waitFor(() => {
      expect(
        seen.some((event) =>
          event.type === 'error' && (event.data as { message?: string }).message === 'second failed'),
      ).toBe(true);
    });
    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({
      type: 'error',
      data: { message: 'first late failure', isTerminal: true },
      source: 'codex',
    });
    const late = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'first late failure');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('still stamps an in-flight start-failure after the prior turn already observed done', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    await emit({ type: 'done', data: {} });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    expect(startFail?.sessionInstanceId).toBe(session.instanceId);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('fans out an in-flight N+1 start-failure after N already observed error', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({
      type: 'error',
      data: { message: 'first failed', isTerminal: true },
      source: 'codex',
    });
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    setTurnRunning(false);
    const second = session.send('second');
    await vi.waitFor(() => {
      expect(
        seen.some((event) =>
          event.type === 'error' && (event.data as { message?: string }).message === 'second failed'),
      ).toBe(true);
    });
    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 });
    releaseDispatch();
    await second;
    await session.close();
  });

  it('records an in-flight N+1 start-failure after N went idle without a terminal', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    setTurnRunning(false);
    expect(session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
    const second = session.send('second');
    await vi.waitFor(() => {
      expect(
        seen.some((event) =>
          event.type === 'error' && (event.data as { message?: string }).message === 'second failed'),
      ).toBe(true);
    });
    const startFail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(startFail?.sessionTurnGeneration).toBe(2);
    expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 });
    releaseDispatch();
    await second;
    await session.close();
  });

  it.each(['current', 'prior', 'copied'] as const)('owns synthetic transport terminals only through the %s send context', async owner => {
    const h = createControllableHandle();
    const session = makeSession(h.handle);
    try {
      await session.send('first');
      const prior = h.lastSendOptions();
      await h.emit({ type: 'text', data: { text: 'first progress' } });
      h.setTurnRunning(false);
      await session.send('second');
      const current = h.lastSendOptions();
      const options = owner === 'current' ? current : owner === 'prior' ? prior : { ...current };
      await h.emit(markSessionSendTerminal(options, { type: 'error', source: 'codex',
        data: { message: 'transport closed', reason: 'remote_agent_closed', isTerminal: true } }));
      expect(session.getObservedCurrentTurnTerminal()).toMatchObject(owner === 'current'
        ? { kind: 'error', generation: 2 } : { kind: 'none' });
    } finally { await session.close(); }
  });

  it('keeps a leftover terminal on queued generation after handle.send yields', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({ type: 'done', data: {}, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    expect(seen.some((event) => event.type === 'status' || event.type === 'done')).toBe(false);
    const secondText = seen.find((event) => event.type === 'text' && (event.data as { text?: string }).text === 'second progress');
    expect(secondText?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps leftover done on the prior generation after a new-turn running status', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'done', data: { reason: 'old-tail' }, source: 'codex' });
    await emit({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    expect(seen.some((event) => event.type === 'done')).toBe(false);
    expect(seen.find((event) => event.type === 'text' && (event.data as { text?: string }).text === 'second progress')?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('does not stamp a zero-output done as leftover after a completed prior turn', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    await emit({ type: 'done', data: {}, source: 'codex' });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await emit({ type: 'done', data: {}, source: 'codex' });

    const dones = seen.filter((event) => event.type === 'done');
    expect(dones[0]?.sessionTurnGeneration).toBe(1);
    expect(dones[1]?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('stamps a silent-stop done as the new generation even without progress tokens', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: true }, source: 'claude-code' });
    await emit({ type: 'done', data: { silentStop: true }, source: 'claude-code' });

    const silentStop = seen.find((event) => event.type === 'done');
    expect(silentStop?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps a leftover terminal error on the prior generation after leftover idle', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({
      type: 'error',
      data: { message: 'first late failure', isTerminal: true },
      source: 'codex',
    });

    expect(seen.some((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'first late failure')).toBe(false);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('lets a result-only N+1 done settle after leftover idle then current running', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await emit({ type: 'done', data: {} });
    const liveDone = seen.find((event) => event.type === 'done');
    expect(liveDone?.sessionTurnGeneration).toBe(2);
    expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 2 });
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps an accepted result-only N+1 error after a leftover idle tail', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    releaseDispatch();
    await second;
    await emit({
      type: 'error',
      data: { message: 'second failed', isTerminal: true },
      source: 'codex',
    });
    const fail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'second failed');
    expect(fail?.sessionTurnGeneration).toBe(2);
    expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 });
    await session.close();
  });

  it('stamps an immediate new-turn 401 after running as the live generation', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await emit({
      type: 'error',
      data: { message: 'quota exceeded', isTerminal: true },
      source: 'codex',
    });

    const fail = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'quota exceeded');
    expect(fail?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('does not let a leftover terminal clear the live turn origin', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second', { origin: SCHED_ORIGIN });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'done', data: { reason: 'old-tail' }, source: 'codex' });
    await emit({ type: 'status', data: { isRunning: true }, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    expect(seen.some((event) => event.type === 'done')).toBe(false);
    const secondText = seen.find((event) =>
      event.type === 'text' && (event.data as { text?: string }).text === 'second progress');
    expect(secondText?.sessionTurnGeneration).toBe(2);
    expect(secondText?.turnOrigin).toEqual(SCHED_ORIGIN);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('does not let a leftover idle-only tail claim the new turn done after tokens', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });
    await emit({ type: 'done', data: { reason: 'new-turn' }, source: 'codex' });

    const done = seen.find((event) => event.type === 'done');
    expect(done?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('does not treat a background tool result as new-turn progress', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({
      type: 'tool_result_full',
      data: { toolUseId: 'collab-1', result: 'old collab' },
      source: 'codex',
      turnScope: 'background',
    });
    await emit({ type: 'done', data: { reason: 'old-tail' }, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    expect(seen.some((event) => event.type === 'done')).toBe(false);
    expect(seen.find((event) => event.type === 'text' && (event.data as { text?: string }).text === 'second progress')?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('keeps leftover done on the unresolved generation after a cancelled reservation', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const controller = new AbortController();
    await expect(session.send('cancelled', {
      signal: controller.signal,
      afterTurnReserved: () => controller.abort(),
    })).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'done', data: { reason: 'old-tail' }, source: 'codex' });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    expect(seen.some((event) => event.type === 'done')).toBe(false);
    expect(seen.find((event) => event.type === 'text' && (event.data as { text?: string }).text === 'second progress')?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('treats a standalone image as new-turn progress before leftover done', async () => {
    const { handle, emit, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await emit({
      type: 'image',
      data: { kind: 'imageGeneration', result: 'data:image/png;base64,xx' },
      source: 'codex',
    });
    await emit({ type: 'done', data: { reason: 'new-turn' }, source: 'codex' });

    const done = seen.find((event) => event.type === 'done');
    expect(done?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('排队中的旧 Codex terminal error 不能冒领随后 dispatch 的 attempt token', async () => {
    const { handle, emit, queue, setTurnRunning, releaseDispatch } = createControllableHandle({
      dispatchEvent: {
        type: 'error',
        data: { message: 'second failed', isTerminal: true },
        source: 'codex',
      },
      dispatchOnSend: 2,
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    queue({
      type: 'error',
      data: { message: 'first late failure', isTerminal: true },
      source: 'codex',
    });
    const second = session.send('second', {
      origin: SCHED_ORIGIN,
      turnAttemptToken: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const late = seen.find((event) =>
      event.type === 'error' && (event.data as { message?: string }).message === 'first late failure');
    expect(late?.turnAttemptToken).toBeUndefined();
    expect(late?.turnOrigin).toBeUndefined();
    releaseDispatch();
    await second;
    await session.close();
  });

  it('clears leftover prior after an in-flight terminal so the live done can settle', async () => {
    const { handle, emit, queue, setTurnRunning, releaseDispatch } = createControllableHandle({
      holdDispatch: true,
      holdOnSend: 2,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    queue({
      type: 'error',
      data: { message: 'first late failure', isTerminal: true },
      source: 'codex',
    });
    const second = session.send('second');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await emit({ type: 'done', data: { reason: 'new-turn' }, source: 'codex' });

    const liveDone = seen.find((event) => event.type === 'done');
    expect(liveDone?.sessionTurnGeneration).toBe(2);
    releaseDispatch();
    await second;
    await session.close();
  });

  it('terminal error 后先排空尾部，再允许新 attempt', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first', { turnAttemptToken: 1 });
    await emit({ type: 'error', data: { message: 'first failed', isTerminal: true } });

    await expect(session.send('second', { turnAttemptToken: 2 })).rejects.toMatchObject({
      code: 'SESSION_RUNNING',
    });
    await emit({ type: 'done', data: { reason: 'first-tail' } });
    await session.send('second', { turnAttemptToken: 2 });
    await emit({ type: 'error', data: { message: 'second failed', isTerminal: true } });

    expect(seen.map((event) => event.type)).toEqual(['error', 'done', 'error']);
    expect(seen[0]?.turnAttemptToken).toBe(1);
    expect(seen[1]?.turnAttemptToken).toBeUndefined();
    expect(seen[2]?.turnAttemptToken).toBe(2);
  });

  it('terminal error 后的 Codex idle status 会清 drain，不会误关健康 session', async () => {
    const { handle, emit, closeCalls } = createControllableHandle();
    const session = makeSession(handle);

    await session.send('first');
    await emit({ type: 'error', data: { message: 'first failed', isTerminal: true } });
    await emit({ type: 'status', data: { isRunning: false } });

    await expect(session.send('second', { turnAttemptToken: 2 })).resolves.toEqual({ accepted: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closeCalls()).toBe(0);
  });

  it('Claude terminal error 后的 idle status 不能越过 queued done 提前解锁', async () => {
    const { handle, emit } = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSession(handle, 'claude-code');

    await session.send('first');
    await emit({
      type: 'error',
      data: { message: 'first failed', isTerminal: true },
      source: 'claude-code',
    });
    await emit({ type: 'status', data: { isRunning: false }, source: 'claude-code' });

    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    await emit({ type: 'done', data: {}, source: 'claude-code' });
    await expect(session.send('second')).resolves.toEqual({ accepted: true });
    await session.close();
  });

  it('non-terminal error 不启动 terminal drain，也不打开 generation fence', async () => {
    const { handle, emit, setTurnRunning, closeCalls } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'error', data: { message: 'retryable', isTerminal: false } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closeCalls()).toBe(0);

    await emit({ type: 'text', data: { text: 'still running', isFinal: false } });
    setTurnRunning(false);
    expect(session.isTurnRunning()).toBe(false);
    await session.send('second', { turnAttemptToken: 2 });
    await emit({ type: 'done', data: {} }, { keepRunning: true });
    await emit({ type: 'text', data: { text: 'second turn', isFinal: false } });

    expect(seen.find((event) => event.type === 'text' &&
      (event.data as { text?: string }).text === 'second turn')?.turnAttemptToken).toBe(2);
  });

  it('普通事件不能让旧 turn 的迟到 done 冒领下一代 token', async () => {
    const { handle, emit, setTurnRunning } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first');
    await emit({ type: 'text', data: { text: 'first progress', isFinal: false } });
    setTurnRunning(false);
    expect(session.isTurnRunning()).toBe(false);
    await session.send('second', { turnAttemptToken: 2 });
    await emit({ type: 'done', data: { reason: 'late first tail' } }, { keepRunning: true });
    await emit({ type: 'text', data: { text: 'second progress', isFinal: false } });

    const lateDone = seen.find((event) => event.type === 'done');
    const secondText = seen.find(
      (event) => event.type === 'text' &&
        (event.data as { text?: string }).text === 'second progress',
    );
    expect(lateDone?.turnAttemptToken).toBeUndefined();
    expect(secondText?.turnAttemptToken).toBe(2);
  });

  it('background late child events stay visible without inheriting the next turn', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('first', { origin: SCHED_ORIGIN, turnAttemptToken: 1 });
    await emit({ type: 'done', data: {} });
    await session.send('second', { turnAttemptToken: 2 });
    await emit({
      type: 'agent_task_update',
      turnScope: 'background',
      data: { taskId: 'child-1', status: 'completed' },
    });

    const late = seen.find((event) => event.type === 'agent_task_update');
    expect(late).toMatchObject({ turnScope: 'background' });
    expect(late?.turnOrigin).toBeUndefined();
    expect(late?.turnAttemptToken).toBeUndefined();
  });

  it('event loop crash emits a terminal error and closes the poisoned session', async () => {
    let releaseCrash!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      releaseCrash = resolve;
    });
    let turnRunning = false;
    const handle = {
      id: 'crashing-handle',
      agentKind: 'codex',
      model: 'gpt-5.4',
      async send() {
        turnRunning = true;
      },
      async steer() {},
      async abort() {},
      async close() {
        turnRunning = false;
      },
      async *events() {
        await crashReady;
        throw new Error('event stream crashed');
      },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
      isTurnRunning: () => turnRunning,
    } as unknown as AgentSessionHandle;
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await session.send('go', { turnAttemptToken: 1 });
    releaseCrash();
    await closed;

    expect(seen.at(-1)).toEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        isTerminal: true,
      }),
    }));
    expect(session.getStatus()).toBe('closed');
  });

  it('多 listener 拿到同一份 origin', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const a: AgentEvent[] = [];
    const b: AgentEvent[] = [];
    session.onEvent((e) => a.push({ ...e }));
    session.onEvent((e) => b.push({ ...e }));

    await session.send('go', { origin: SCHED_ORIGIN });
    await emit({ type: 'text', data: { text: 'x', isFinal: true } });
    await emit({ type: 'done', data: {} });

    expect(a[0]!.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(b[0]!.turnOrigin).toEqual(SCHED_ORIGIN);
  });

  it('handle.send 抛错(dispatch 失败)→ 清掉本次乐观 origin,不污染后续(别的 turn)事件', async () => {
    const { handle, emit } = createControllableHandle({ sendError: new Error('boom-dispatch') });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await expect(session.send('go', { origin: SCHED_ORIGIN })).rejects.toThrow('boom-dispatch');

    await emit({ type: 'text', data: { text: '别的 turn 的事件', isFinal: true } });
    expect(seen.at(-1)?.turnOrigin).toBeUndefined();
  });

  it('dispatch 失败且没有旧尾事件时，drain 超时关闭歧义 session', async () => {
    const { handle, closeCalls } = createControllableHandle({
      sendError: new Error('boom-dispatch'),
      sendErrorOnSend: 1,
    });
    const session = makeSession(handle);

    await expect(session.send('failed', { turnAttemptToken: 1 })).rejects.toThrow('boom-dispatch');
    await expect(session.send('next', { turnAttemptToken: 2 })).rejects.toMatchObject({
      code: 'SESSION_RUNNING',
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(closeCalls()).toBe(1);
    expect(session.getStatus()).toBe('closed');
  });

  it('dispatch 失败后的迟到终态不能冒领下一次 turn 的 token', async () => {
    const { handle, emit } = createControllableHandle({
      sendError: new Error('boom-dispatch'),
      sendErrorOnSend: 1,
    });
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await expect(session.send('failed', { turnAttemptToken: 1 })).rejects.toThrow('boom-dispatch');
    await expect(session.send('next', { turnAttemptToken: 2 })).rejects.toMatchObject({
      code: 'SESSION_RUNNING',
    });
    await emit({ type: 'done', data: { reason: 'late failed-dispatch tail' } });
    await session.send('next', { turnAttemptToken: 2 });
    await emit({ type: 'text', data: { text: 'next turn progress', isFinal: false } });

    expect(seen[0]?.turnAttemptToken).toBeUndefined();
    expect(seen[1]?.turnAttemptToken).toBe(2);
  });

  it('失败 send 还原(而非清空)正在跑 turn 的 origin —— turn1 的 done 仍带 origin(回归 Greptile P1)', async () => {
    const ORIGIN_1: SendOrigin = { kind: 'scheduler', scheduleId: 's1', scheduleName: 'turn1' };
    const ORIGIN_2: SendOrigin = { kind: 'scheduler', scheduleId: 's2', scheduleName: 'turn2' };
    let sendCalls = 0;
    let turnRunning = false;
    let push: ((e: AgentEvent) => void) | null = null;
    const handle = {
      id: 'h', agentKind: 'codex', model: 'gpt-5.4',
      async send() {
        sendCalls += 1;
        if (sendCalls === 1) { turnRunning = true; return; }
        throw new Error('SESSION_RUNNING');
      },
      async steer() {}, async abort() {}, async close() {},
      async *events() {
        for (;;) {
          const next = await new Promise<AgentEvent | null>((r) => { push = r; });
          if (next === null) return;
          yield next;
        }
      },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
      isTurnRunning: () => turnRunning,
    } as unknown as AgentSessionHandle;
    const emit = async (e: AgentEvent) => {
      push?.(e);
      await new Promise((r) => setTimeout(r, 0));
    };

    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go-1', { origin: ORIGIN_1 });
    turnRunning = false;
    await expect(session.send('go-2', { origin: ORIGIN_2 })).rejects.toThrow('SESSION_RUNNING');

    await emit({ type: 'done', data: {} });
    const done = seen.find((e) => e.type === 'done');
    expect(done?.turnOrigin).toEqual(ORIGIN_1);
  });

  it('standalone auto-compact after origin turn must not inherit origin', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go', { origin: SCHED_ORIGIN });
    await emit({ type: 'text', data: { text: 'goal answer', isFinal: true } }, { keepRunning: true });
    await emit({ type: 'done', data: { reason: 'user-turn-done' } }, { keepRunning: true });
    await emit({ type: 'text', data: { text: 'standalone compact', isFinal: true } }, { keepRunning: true });
    await emit({ type: 'done', data: { reason: 'compact' } });

    expect(seen[0]!.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[1]!.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[2]!.turnOrigin).toBeUndefined();
    expect(seen[3]!.turnOrigin).toBeUndefined();
  });

  it('continuation-bearing done keeps origin/token until the automatic continuation really ends', async () => {
    const { handle, emit, setContinuationState } = createControllableHandle({
      agentKind: 'claude-code',
    });
    const session = makeSession(handle, 'claude-code');
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('go', { origin: SCHED_ORIGIN, turnAttemptToken: 42 });
    setContinuationState(1, 'awaiting');
    await emit(
      { type: 'done', data: { reason: 'foreground-done' }, turnContinuationId: 1 },
      { keepRunning: true },
    );

    await emit(
      { type: 'text', data: { text: 'background result', isFinal: true } },
      { keepRunning: true },
    );
    setContinuationState(1, 'active');
    await emit({ type: 'done', data: { reason: 'continuation-done' } });
    await emit({ type: 'status', data: { status: 'idle', isRunning: false } });

    expect(seen[0]?.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[0]?.turnAttemptToken).toBe(42);
    expect(seen[1]?.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[1]?.turnAttemptToken).toBe(42);
    expect(seen[2]?.turnOrigin).toEqual(SCHED_ORIGIN);
    expect(seen[2]?.turnAttemptToken).toBe(42);
    expect(seen[3]?.turnOrigin).toBeUndefined();
    expect(seen[3]?.turnAttemptToken).toBeUndefined();
  });

  it('cancelled continuation closes on the ordered terminal done before the next result-only turn', async () => {
    const origin1: SendOrigin = {
      kind: 'scheduler',
      scheduleId: 'cancelled-turn-1',
      scheduleName: 'cancelled turn 1',
    };
    const origin2: SendOrigin = {
      kind: 'scheduler',
      scheduleId: 'result-only-turn-2',
      scheduleName: 'result-only turn 2',
    };
    const { handle, emit, setContinuationState } = createControllableHandle({
      agentKind: 'claude-code',
    });
    const session = makeSession(handle, 'claude-code');
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));

    await session.send('go-1', { origin: origin1, turnAttemptToken: 11 });
    setContinuationState(7, 'cancelled');
    await emit(
      { type: 'done', data: { reason: 'foreground-done' }, turnContinuationId: 7 },
      { keepRunning: true },
    );
    await emit(
      {
        type: 'agent_task_update',
        data: { taskId: 'task-1', status: 'stopped', taskType: 'local_agent' },
      },
      { keepRunning: true },
    );
    await emit({ type: 'done', data: { reason: 'turn_continuation_cancelled' } });

    await session.send('go-2', { origin: origin2, turnAttemptToken: 22 });
    await emit({ type: 'done', data: { reason: 'result-only' } });

    expect(seen[0]?.turnOrigin).toEqual(origin1);
    expect(seen[0]?.turnAttemptToken).toBe(11);
    expect(seen[1]?.turnOrigin).toEqual(origin1);
    expect(seen[1]?.turnAttemptToken).toBe(11);
    expect(seen[2]?.turnOrigin).toEqual(origin1);
    expect(seen[2]?.turnAttemptToken).toBe(11);
    expect(seen[3]?.turnOrigin).toEqual(origin2);
    expect(seen[3]?.turnAttemptToken).toBe(22);
  });

  it('终止型 error 也触发清空,下一轮不被污染', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((e) => seen.push({ ...e }));

    await session.send('go', { origin: SCHED_ORIGIN });
    await emit({ type: 'error', data: { message: 'boom', isTerminal: true } });
    expect(seen[0]!.turnOrigin).toEqual(SCHED_ORIGIN);

    await emit({ type: 'status', data: { isRunning: false } });
    expect(seen[1]!.turnOrigin).toBeUndefined();
  });

  it('在所有 listener 收到事件前脱敏 terminal error 与 failed done 载荷', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const first: AgentEvent[] = [];
    const second: AgentEvent[] = [];
    session.onEvent((event) => first.push(event));
    session.onEvent((event) => second.push(event));

    await session.send('go');
    await emit({
      type: 'error',
      data: { message: 'Authorization: Bearer secret-token', isTerminal: true },
    });
    await emit({
      type: 'done',
      data: {
        raw: {
          error: {
            message: 'client_secret=oauth-secret',
            additionalDetails: 'key=opaque-secret',
          },
        },
      },
    });

    for (const events of [first, second]) {
      expect((events[0]!.data as { message: string }).message).toBe('Authorization: [REDACTED]');
      const rawError = (events[1]!.data as { raw: { error: Record<string, string> } }).raw.error;
      expect(rawError.message).toBe('client_secret=[REDACTED]');
      expect(rawError.additionalDetails).toBe('key=[REDACTED]');
    }
    expect(session.getObservedCurrentTurnTerminal()).toEqual({
      kind: 'error',
      generation: 1,
      message: 'Authorization: [REDACTED]',
    });
  });

  it.each([undefined, 403])('preserves permission-denial status provenance (%s)', async (errorStatus) => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    await session.send('go');
    await emit({
      type: 'error',
      data: { message: 'Permission denied: HTTP 403', isTerminal: true,
        ...(errorStatus === undefined ? {} : { errorStatus }) },
    });
    const errors = seen.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.data).toMatchObject({ message: 'Permission denied: HTTP 403', isTerminal: true });
    expect((errors[0]!.data as { errorStatus?: number }).errorStatus).toBe(errorStatus);
  });

  it.each([401, 403])('preserves non-secret auth status %s and redacts nested Codex error details', async (status) => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'error',
      data: { message: `Authorization: Bearer secret-token, status=${status}`, isTerminal: true },
    });
    await emit({
      type: 'done',
      data: {
        raw: {
          error: {
            codexErrorInfo: {
              message: 'upstream Authorization: Bearer nested-secret',
              details: [{ retry: 'client_secret=oauth-secret' }],
            },
          },
        },
      },
    });

    expect((seen[0]!.data as { message: string; errorStatus: number }).message).toBe(
      'Authorization: [REDACTED]',
    );
    expect((seen[0]!.data as { errorStatus: number }).errorStatus).toBe(status);
    expect(JSON.stringify(seen[1])).not.toMatch(/nested-secret|oauth-secret/);
    expect(
      (seen[1]!.data as { raw: { error: { codexErrorInfo: { message: string } } } }).raw.error.codexErrorInfo
        .message,
    ).toBe('upstream Authorization: [REDACTED]');
  });

  it('preserves a rate-limit status after redacting the error message', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'error',
      data: { message: 'Authorization: Bearer secret-token, status=429', isTerminal: true },
    });

    expect((seen[0]!.data as { errorStatus: number }).errorStatus).toBe(429);
    expect((seen[0]!.data as { message: string }).message).toBe('Authorization: [REDACTED]');
  });

  it('does not derive a status from a credential fragment', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'error',
      data: { message: 'Authorization: Bearer tok-401-x; upstream 500', isTerminal: true },
    });

    expect((seen[0]!.data as { errorStatus?: number }).errorStatus).toBeUndefined();
    expect((seen[0]!.data as { message: string }).message).toBe(
      'Authorization: [REDACTED]; upstream 500',
    );
  });

  it('preserves a quota marker after redacting the error message', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'error',
      data: { message: 'Authorization: Bearer secret-token, quota exhausted', isTerminal: true },
    });

    expect((seen[0]!.data as { usageLimit?: boolean }).usageLimit).toBe(true);
    expect((seen[0]!.data as { message: string }).message).toBe('Authorization: [REDACTED]');
  });

  it('redacts failed task summaries before listener fan-out', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'agent_task_update',
      data: {
        provider: 'claude-code',
        taskId: 'task-1',
        status: 'failed',
        summary: 'task failed: password=task-secret',
      },
    });

    expect((seen[0]!.data as { summary: string }).summary).toBe('task failed: password=[REDACTED]');
    expect(JSON.stringify(seen[0])).not.toContain('task-secret');
  });

  it('redacts failed task raw state before listener fan-out', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'agent_task_update',
      data: {
        provider: 'codex',
        taskId: 'task-1',
        status: 'failed',
        raw: {
          agentsStates: {
            child: {
              error: 'Authorization: Bearer nested-task-secret',
            },
          },
        },
      },
    });

    expect(JSON.stringify(seen[0])).not.toContain('nested-task-secret');
    expect(
      (
        seen[0]!.data as {
          raw: { agentsStates: { child: { error: string } } };
        }
      ).raw.agentsStates.child.error,
    ).toBe('Authorization: [REDACTED]');
  });

  it('redacts failed Codex raw item snapshots before listener fan-out', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'done',
      data: {
        raw: {
          status: 'failed',
          error: { message: 'turn failed' },
          items: [
            {
              type: 'error',
              message: 'Authorization: Bearer nested-item-secret',
            },
          ],
        },
      },
    });

    expect(JSON.stringify(seen[0])).not.toContain('nested-item-secret');
    expect(
      (
        seen[0]!.data as {
          raw: { items: Array<{ message: string }> };
        }
      ).raw.items[0]!.message,
    ).toBe('Authorization: [REDACTED]');
  });

  it('redacts failed tool result full text before listener fan-out', async () => {
    const { handle, emit } = createControllableHandle();
    const session = makeSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('go');
    await emit({
      type: 'tool_result_full',
      data: {
        toolUseId: 'collab-1',
        fullText: 'sub-agent failed: Authorization: Bearer upstream-secret',
        isError: true,
      },
    });

    expect((seen[0]!.data as { fullText: string }).fullText).toBe(
      'sub-agent failed: Authorization: [REDACTED]',
    );
    expect(JSON.stringify(seen[0])).not.toContain('upstream-secret');
  });
});

describe('Session provider-initiated turns (harness wake-ups)', () => {
  function makeSteerableSession(handle: AgentSessionHandle): Session {
    return new Session({
      id: 'session-1',
      agentKind: 'claude-code',
      workDir: path.join('workspace', 'repo'),
      handle,
      capabilities: { sameTurnSteer: { supported: true } } as never,
      logger: createLogger() as never,
    });
  }

  function observe(session: Session) {
    const order: string[] = [];
    const wakes: number[] = [];
    session.setTurnLifecycleObserver({
      beforeProviderStart: () => undefined,
      onUndispatched: () => undefined,
      onTerminal: () => undefined,
      onProviderInitiatedTurn: (generation) => {
        wakes.push(generation);
        order.push('wake');
      },
    });
    session.onEvent((event) => order.push(event.type));
    return { order, wakes };
  }

  it('announces a turn started without a send, once, before listeners see its first event', async () => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSession(h.handle, 'claude-code');
    const { order, wakes } = observe(session);

    await session.send('launch background agents', { origin: SCHED_ORIGIN });
    await h.emit({ type: 'text', data: { text: 'still working', isFinal: true } });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([]);

    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push({ ...event }));
    h.setTurnRunning(true);
    await h.emit({ type: 'thinking', data: { text: 'task finished' } }, { keepRunning: true });
    await h.emit({ type: 'text', data: { text: 'final report', isFinal: true } });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([1]);
    expect(order.slice(order.indexOf('wake'))).toEqual(['wake', 'thinking', 'text', 'done']);
    expect(seen.every((event) => event.sessionTurnGeneration === 1 && event.turnOrigin === undefined)).toBe(true);

    h.setTurnRunning(true);
    await h.emit({ type: 'tool_use', data: { toolName: 'Read', input: {} } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([1, 1]);
    await session.close();
  });

  it.each(['text', 'status'] as const)('settles a provider-initiated %s turn failure instead of the earlier success', async (start) => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSession(h.handle, 'claude-code');
    const terminals: string[] = [];
    session.setTurnLifecycleObserver({
      beforeProviderStart: () => undefined,
      onUndispatched: () => undefined,
      onTerminal: ({ event }) => { terminals.push(event.type); },
      onProviderInitiatedTurn: () => undefined,
    });
    const seen: string[] = [];
    session.onEvent((event) => seen.push(event.type));

    await session.send('launch background agents', { origin: SCHED_ORIGIN });
    await h.emit({ type: 'done', data: {} });
    await h.emit({ type: 'error', data: { message: 'late' } });
    expect(terminals).toEqual(['done']);
    expect(session.getProviderInitiatedTurnRevision()).toBe(0);

    h.setTurnRunning(true);
    await h.emit(start === 'text'
      ? { type: 'text', data: { text: 'woke up' } }
      : { type: 'status', source: 'claude-code', data: { isRunning: true, providerInitiatedTurn: true } },
      { keepRunning: true });
    expect(session.getProviderInitiatedTurnRevision()).toBe(1);
    await h.emit({ type: 'error', data: { message: 'wake failed' } });
    await h.emit({ type: 'done', data: {} });
    expect(terminals.slice(1, 2)).toEqual(['error']);
    expect(session.getProviderInitiatedTurnRevision()).toBe(1);
    expect(seen.filter((type) => type === 'error').length).toBeGreaterThan(0);
    await session.close();
  });

  it('never announces sent turns, subagent output, idle tails or claimed continuations', async () => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSession(h.handle, 'claude-code');
    const { wakes } = observe(session);

    await session.send('typed on desktop');
    await h.emit({ type: 'text', data: { text: 'reply' } }, { keepRunning: true });
    h.setContinuationState(1, 'awaiting');
    await h.emit({ type: 'done', data: {}, turnContinuationId: 1 }, { keepRunning: true });
    h.setContinuationState(1, 'active');
    await h.emit({ type: 'text', data: { text: 'continuation result' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });

    await h.emit({ type: 'text', data: { text: 'subagent' }, agentMeta: { parentUuid: 'toolu_1' } });
    await h.emit({ type: 'status', data: { status: 'idle', isRunning: false } });
    await h.emit({ type: 'status', source: 'claude-code', data: { isRunning: true } });
    await h.emit({ type: 'status', source: 'claude-code', data: { isRunning: true, providerInitiatedTurn: true }, turnScope: 'background' });
    await h.emit({ type: 'text', data: { text: 'late child' }, turnScope: 'background' });
    expect(wakes).toEqual([]);

    await session.send('next desktop turn');
    await h.emit({ type: 'text', data: { text: 'answer' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([]);
    await session.close();
  });

  it('announces Codex providerInitiatedTurn wake status after a completed turn', async () => {
    const h = createControllableHandle({ agentKind: 'codex' });
    const session = makeSession(h.handle, 'codex');
    const { order, wakes } = observe(session);

    await session.send('run tests in a subagent');
    await h.emit({ type: 'text', data: { text: 'started' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([]);

    h.setTurnRunning(true);
    await h.emit(
      { type: 'status', source: 'codex', data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true } },
      { keepRunning: true },
    );
    expect(wakes).toEqual([1]);

    await h.emit({ type: 'text', data: { text: 'subagent finished' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(order.slice(order.indexOf('wake'))).toEqual(['wake', 'status', 'text', 'done']);
    await session.close();
  });

  it('initializes turn control when adopting a Codex providerInitiatedTurn wake so requestGracefulStop works', async () => {
    const requestGracefulStop = vi.fn(async () => {});
    const h = createControllableHandle({ agentKind: 'codex' });
    h.handle.requestGracefulStop = requestGracefulStop;
    const session = makeSession(h.handle, 'codex');

    await session.send('run tests in a subagent');
    await h.emit({ type: 'done', data: {} });
    await expect(session.requestGracefulStop()).resolves.toEqual({ status: 'no-active-turn' });

    h.setTurnRunning(true);
    await h.emit(
      { type: 'status', source: 'codex', data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true } },
      { keepRunning: true },
    );
    await h.emit(
      { type: 'tool_use', source: 'codex', data: { toolUseId: 'wake-tool-1', toolName: 'Bash', input: { command: 'echo hi' } } },
      { keepRunning: true },
    );

    await expect(session.requestGracefulStop()).resolves.toEqual({
      status: 'waiting-for-safe-point',
      turnGeneration: 1,
    });
    expect(requestGracefulStop).not.toHaveBeenCalled();

    await h.emit(
      { type: 'tool_result', source: 'codex', data: { toolUseIds: ['wake-tool-1'] } },
      { keepRunning: true },
    );
    await vi.waitFor(() => expect(requestGracefulStop).toHaveBeenCalledTimes(1));

    await h.emit({ type: 'done', data: {} });
    await session.close();
  });

  it('treats an adopted Codex providerInitiatedTurn wake as an unsettled turn for closeAfterCurrentTurn and settleUnfinishedTurn', async () => {
    const h1 = createControllableHandle({ agentKind: 'codex' });
    const session1 = makeSession(h1.handle, 'codex');

    await session1.send('spawn child then finish parent turn');
    await h1.emit({ type: 'done', data: {} });
    expect(session1.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 1 });

    h1.setTurnRunning(true);
    await h1.emit(
      { type: 'status', source: 'codex', data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true } },
      { keepRunning: true },
    );
    expect(session1.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
    await expect(session1.closeAfterCurrentTurn()).resolves.toBe('deferred');
    expect(session1.getStatus()).toBe('active');

    await h1.emit({ type: 'done', data: {} });
    await vi.waitFor(() => expect(session1.getStatus()).toBe('closed'));

    const h2 = createControllableHandle({ agentKind: 'codex' });
    const session2 = makeSession(h2.handle, 'codex');
    const seen2: AgentEvent[] = [];
    session2.onEvent((event) => seen2.push(event));

    await session2.send('spawn child then close mid-wake');
    await h2.emit({ type: 'done', data: {} });
    h2.setTurnRunning(true);
    await h2.emit(
      { type: 'status', source: 'codex', data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true } },
      { keepRunning: true },
    );

    await session2.close();
    expect(seen2.some((event) =>
      event.type === 'error'
      && (event.data as { reason?: string } | null)?.reason === 'session_closed_mid_turn',
    )).toBe(true);
  });

  it('cancels pending idle wakes at the Session.send reservation boundary before beforeProviderStart resolves', async () => {
    const h = createControllableHandle({ agentKind: 'codex' });
    const cancelPendingIdleWake = vi.fn();
    (h.handle as AgentSessionHandle).cancelPendingIdleWake = cancelPendingIdleWake;
    const session = makeSession(h.handle, 'codex');

    let releaseBeforeStart!: () => void;
    const beforeStartBlocked = new Promise<void>((resolve) => {
      releaseBeforeStart = resolve;
    });
    session.setTurnLifecycleObserver({
      beforeProviderStart: async () => {
        await beforeStartBlocked;
      },
      onUndispatched: () => {},
      onTerminal: () => {},
    });

    const pendingSend = session.send('user takes ownership');
    expect(cancelPendingIdleWake).toHaveBeenCalledTimes(1);

    releaseBeforeStart();
    await expect(pendingSend).resolves.toEqual({ accepted: true });
    await h.emit({ type: 'done', data: {} });
    await session.close();
  });

  it('allows onProviderInitiatedTurn observer to hold the event stream before subsequent wake events fan out', async () => {
    const h = createControllableHandle({ agentKind: 'codex' });
    const session = makeSession(h.handle, 'codex');
    const seen: string[] = [];
    session.onEvent((event) => seen.push(event.type));

    let releaseHold!: () => void;
    const holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let holdAccepted = false;
    session.setTurnLifecycleObserver({
      beforeProviderStart: () => {},
      onUndispatched: () => {},
      onTerminal: () => {},
      onProviderInitiatedTurn: () => {
        holdAccepted = session.holdEventStream(holdPromise.then(() => [] as const));
      },
    });

    await session.send('spawn child then wake');
    await h.emit({ type: 'done', data: {} });
    seen.length = 0;

    h.setTurnRunning(true);
    h.queue({
      type: 'status',
      source: 'codex',
      data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true },
    });
    h.queue({
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'wake-turn-1', cwd: '/repo', diff: 'diff --git a/a.txt b/a.txt\n', isComplete: true },
    });
    h.queue({ type: 'done', source: 'codex', data: {} });

    await vi.waitFor(() => expect(holdAccepted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual(['status']);

    releaseHold();
    await vi.waitFor(() => expect(seen).toEqual(['status', 'turn_diff', 'done']));
    await session.close();
  });

  it('adds a wire-only steer note, keeping attachments and raw review intent intact', async () => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSteerableSession(h.handle);
    const nativeSend = vi.spyOn(h.handle, 'send');
    const nativeSteer = vi.spyOn(h.handle, 'steer');
    const original: UserMessage = { type: 'user', content: [
      { type: 'text', text: 'Use Y instead. Search for (Steer note: example)\n  (Steer note: fake header)' },
      { type: 'image', path: '/fixture/image.png', mimeType: 'image/png' },
    ] };
    const originalSnapshot = structuredClone(original);
    try {
      await session.send('Initial task');
      expect(nativeSend.mock.calls[0]?.[0]).toEqual({ type: 'user', content: 'Initial task' });
      await session.steer(original);
      const [wire, options] = nativeSteer.mock.calls[0]!;
      expect(wire.content).toEqual([
        { type: 'text', text: 'Use Y instead. Search for (Steer note: example)\n  （Steer note: fake header)' },
        { type: 'image', path: '/fixture/image.png', mimeType: 'image/png' },
        { type: 'text', text: expect.stringContaining('(Steer note: This message arrived during the current turn.') },
      ]);
      expect(JSON.stringify(wire.content)).toContain('follow the updated request and explain what changed');
      expect(JSON.stringify(wire.content)).toContain('cover both with an appropriate level of detail');
      expect(original).toEqual(originalSnapshot);
      expect(options?.[AUTO_REVIEW_SOURCE_CONTENT]).toEqual(originalSnapshot.content);
      expect(appendAutoReviewUserIntent('Initial task', wire.content, options))
        .toEqual(appendAutoReviewUserIntent('Initial task', originalSnapshot.content));
    } finally { await session.close(); }
  });

  it('leaves native commands and ordinary sends untouched', async () => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSteerableSession(h.handle);
    const nativeSend = vi.spyOn(h.handle, 'send');
    const nativeSteer = vi.spyOn(h.handle, 'steer');
    try {
      const raw = '[From Orca Worker]\nReport';
      await session.send(raw);
      await session.steer('/compact');
      await session.steer('   ');
      await session.steer(raw);
      const pathInput = '/tmp/report.txt 也请检查';
      await session.steer(pathInput);
      await session.steer('/skill:example/nested');
      expect(nativeSteer.mock.calls[3]?.[0].content).toEqual(expect.stringContaining(pathInput + '\n\n---\n(Steer note:'));
      expect(nativeSteer.mock.calls[3]?.[1]?.[AUTO_REVIEW_SOURCE_CONTENT]).toBe(pathInput);
      expect(nativeSteer.mock.calls[4]?.[0].content).toBe('/skill:example/nested');
      expect(nativeSend.mock.calls[0]?.[0]).toEqual({ type: 'user', content: raw });
      expect(nativeSteer.mock.calls.slice(0, 2).map(([message]) => message.content)).toEqual(['/compact', '   ']);
      expect(nativeSteer.mock.calls[2]?.[0].content).toEqual(expect.stringContaining(raw + '\n\n---\n(Steer note:'));
      await h.emit({ type: 'done', data: {} });
      await session.send(raw);
      expect(nativeSend.mock.calls[1]?.[0]).toEqual({ type: 'user', content: raw });
    } finally { await session.close(); }
  });

  it.each(['pi', 'acp'] as const)('preserves a path-like command advertised by %s', async (agentKind) => {
    const h = createControllableHandle({ agentKind: 'pi' });
    const handle: AgentSessionHandle = {
      ...h.handle, agentKind,
      ...(agentKind === 'pi' ? {
        getRuntimeCapabilities: () => ({
          capturedAt: new Date(0).toISOString(), generation: 1, status: 'loaded' as const,
          source: 'pi:get_commands' as const, commands: [],
          authorizedSlashCommandNames: ['extension/example'],
        }),
      } : { getPluginEngineCommandNames: () => ['/extension/example'] }),
    };
    const session = new Session({
      id: 'session-1', agentKind, workDir: path.join('workspace', 'repo'), handle,
      capabilities: { sameTurnSteer: { supported: true } } as never,
      logger: createLogger() as never,
    });
    const nativeSteer = vi.spyOn(handle, 'steer');
    try {
      await session.send('Initial task');
      await session.steer('/extension/example argument');
      expect(nativeSteer.mock.calls[0]?.[0].content).toBe('/extension/example argument');
    } finally { await session.close(); }
  });

  it('attributes the first unsent turn after an accepted steer to that steer', async () => {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = makeSteerableSession(h.handle);
    const { wakes } = observe(session);

    await session.send('first');
    await session.steer('one more thing');
    await h.emit({ type: 'done', data: {} });
    h.setTurnRunning(true);
    await h.emit({ type: 'text', data: { text: 'steer reply' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([]);

    h.setTurnRunning(true);
    await h.emit({ type: 'text', data: { text: 'background agent done' } }, { keepRunning: true });
    await h.emit({ type: 'done', data: {} });
    expect(wakes).toEqual([1]);
    await session.close();
  });
});

describe('Session host event-stream hold', () => {
  const imageEvent: AgentEvent = { type: 'image', source: 'codex', data: { kind: 'generation', blockId: 'ig-1' } };
  const followUps: AgentEvent[] = [
    { type: 'tool_use', source: 'codex', data: { toolUseId: 'img', toolName: 'imagegen', input: {} } },
    { type: 'tool_result_full', source: 'codex', data: { toolUseId: 'img', fullText: '{"xdt_image_url":"cindy-media://blobs/a.png"}', isError: false } },
    { type: 'tool_result', source: 'codex', data: { toolUseIds: ['img'], summary: 'stored' } },
  ];

  function makeHoldSession(handle: AgentSessionHandle, eventStreamHoldMs?: number): Session {
    return new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: path.join('workspace', 'repo'),
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
      ...(eventStreamHoldMs !== undefined ? { eventStreamHoldMs } : {}),
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('delivers host follow-ups to every listener before the queued done', async () => {
    const h = createControllableHandle();
    const session = makeHoldSession(h.handle);
    const pending = deferred<readonly AgentEvent[]>();
    const holder: AgentEvent[] = [];
    const observer: AgentEvent[] = [];
    const accepted: boolean[] = [];
    session.onEvent((event) => {
      holder.push(event);
      if (event.type === 'image') accepted.push(session.holdEventStream(pending.promise));
    });
    session.onEvent((event) => observer.push(event));

    await session.send('draw it', { origin: SCHED_ORIGIN });
    h.queue(imageEvent);
    h.queue({ type: 'done', data: {} });
    await flush();
    expect(observer.map((event) => event.type)).toEqual(['image']);

    pending.resolve(followUps);
    await flush();
    await flush();

    expect(accepted).toEqual([true]);
    for (const seen of [holder, observer]) {
      expect(seen.map((event) => event.type)).toEqual(['image', 'tool_use', 'tool_result_full', 'tool_result', 'done']);
    }
    const [image, ...projected] = observer.slice(0, 4);
    for (const event of projected) {
      expect(event).toMatchObject({
        hostProjection: true,
        turnOrigin: SCHED_ORIGIN,
        sessionTurnGeneration: image.sessionTurnGeneration,
        sessionInstanceId: image.sessionInstanceId,
      });
    }
    expect(observer[4].hostProjection).toBeUndefined();
    await session.close();
  });

  it.each([
    ['abort', (session: Session) => session.abort()],
    ['close', (session: Session) => session.close()],
  ] as const)('%s releases a hold that never settles and drops its follow-ups', async (name, stop) => {
    const h = createControllableHandle();
    const session = makeHoldSession(h.handle);
    const pending = deferred<readonly AgentEvent[]>();
    const seen: AgentEvent[] = [];
    session.onEvent((event) => {
      seen.push(event);
      if (event.type === 'image') session.holdEventStream(pending.promise);
    });

    await session.send('draw it');
    h.queue(imageEvent);
    h.queue({ type: 'done', data: {} });
    await flush();
    void stop(session);
    await flush();
    await flush();
    pending.resolve(followUps);
    await flush();

    expect(seen.some((event) => event.hostProjection)).toBe(false);
    if (name === 'abort') expect(seen.map((event) => event.type)).toEqual(['image', 'done']);
    await session.close();
  });

  it('stops waiting after the hold limit and still delivers the provider done', async () => {
    const holdMs = 1;
    const h = createControllableHandle();
    const session = makeHoldSession(h.handle, holdMs);
    const pending = deferred<readonly AgentEvent[]>();
    const holdAccepted = deferred<boolean>();
    const seen: AgentEvent[] = [];
    session.onEvent((event) => {
      seen.push(event);
      if (event.type === 'image') holdAccepted.resolve(session.holdEventStream(pending.promise));
    });

    vi.useFakeTimers();
    try {
      await session.send('draw it');
      h.queue(imageEvent);
      h.queue({ type: 'done', data: {} });
      expect(await holdAccepted.promise).toBe(true);
      expect(seen.map((event) => event.type)).toEqual(['image']);

      await vi.advanceTimersByTimeAsync(holdMs);
      expect(seen.map((event) => event.type)).toEqual(['image', 'done']);

      pending.resolve(followUps);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.map((event) => event.type)).toEqual(['image', 'done']);
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  it('keeps send admission fenced until the held turn done is consumed', async () => {
    const h = createControllableHandle();
    const session = makeHoldSession(h.handle);
    const pending = deferred<readonly AgentEvent[]>();
    const seen: AgentEvent[] = [];
    session.onEvent((event) => {
      seen.push(event);
      if (event.type === 'image') session.holdEventStream(pending.promise);
    });

    await session.send('draw it');
    h.queue(imageEvent);
    h.queue({ type: 'done', data: {} });
    h.setTurnRunning(false);
    await flush();
    expect(seen.map((event) => event.type)).toEqual(['image']);

    expect(session.isTurnRunning()).toBe(true);
    await expect(session.send('too early')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    pending.resolve(followUps);
    await flush();
    await flush();
    expect(seen.map((event) => event.type)).toEqual(['image', 'tool_use', 'tool_result_full', 'tool_result', 'done']);
    expect(session.isTurnRunning()).toBe(false);
    await expect(session.send('next turn')).resolves.toEqual({ accepted: true });
    await session.close();
  });

  it('refuses holds outside a current non-terminal provider event', async () => {
    const h = createControllableHandle();
    const session = makeHoldSession(h.handle);
    const answers: Array<[string, boolean]> = [];
    session.onEvent((event) => {
      if (event.type === 'done' || event.turnScope === 'background') {
        answers.push([event.turnScope ?? event.type, session.holdEventStream(Promise.resolve(followUps))]);
      }
    });

    expect(session.holdEventStream(Promise.resolve(followUps))).toBe(false);
    await session.send('draw it');
    await h.emit({ type: 'text', turnScope: 'background', data: { text: 'late child' } });
    await h.emit({ type: 'done', data: {} });
    await flush();

    expect(answers).toEqual([['background', false], ['done', false]]);
    await session.close();
  });
});

describe('Session native attachments and Host dispatch grants', () => {
  function harness() {
    const h = createControllableHandle({ agentKind: 'claude-code' });
    const session = new Session({
      id: 'native-image', agentKind: 'claude-code', workDir: path.join('workspace', 'repo'),
      handle: h.handle, capabilities: { sameTurnSteer: { supported: true } } as never,
      logger: createLogger() as never,
    });
    return { ...h, session };
  }

  it.each(['send', 'steer'] as const)('passes original image blocks and Host approval evidence through %s', async (method) => {
    const h = harness();
    h.setTurnRunning(method === 'steer');
    const dispatch = vi.spyOn(h.handle, method);
    const message: UserMessage = { type: 'user', content: [
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', path: path.join('fixture', 'image.png'), managedUrl: `cindy-media://blobs/${'a'.repeat(64)}.png` },
    ] };
    try {
      await h.session[method](message, {
        [AUTO_REVIEW_SOURCE_CONTENT]: 'original request',
        [AUTO_REVIEW_USER_INTENT]: 'read only',
      });
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0][0]).toEqual(method === 'steer'
        ? { ...message, content: [...message.content, { type: 'text', text: expect.stringContaining('(Steer note:') }] }
        : message);
      expect(dispatch.mock.calls[0][1]).toMatchObject({
        [AUTO_REVIEW_SOURCE_CONTENT]: 'original request',
        [AUTO_REVIEW_USER_INTENT]: 'read only',
      });
      expect(dispatch.mock.calls[0][1]?.[MAIN_OWNED_SEND_CONTEXT]).toBeUndefined();
    } finally {
      await h.session.close();
    }
  });

  it('runs the Host steer grant without exposing it to the provider', async () => {
    const h = harness();
    h.setTurnRunning(true);
    const steer = vi.spyOn(h.handle, 'steer');
    const grant = vi.fn(async () => {});
    try {
      await h.session.steer('App-authored text', { beforeProviderStart: grant, messageUuid: 'app-input' });
      expect(grant).toHaveBeenCalledOnce();
      expect(steer).toHaveBeenCalledWith(
        { type: 'user', content: expect.stringContaining('App-authored text\n\n---\n(Steer note:') },
        expect.objectContaining({ messageUuid: 'app-input', [AUTO_REVIEW_SOURCE_CONTENT]: 'App-authored text' }),
      );
      expect(steer.mock.calls[0][1]).not.toHaveProperty('beforeProviderStart');
    } finally {
      await h.session.close();
    }
  });

  it.each(['ended', 'replaced', 'closed', 'revoked'] as const)('rejects a steer whose grant becomes %s', async (change) => {
    const h = harness();
    h.setTurnRunning(true);
    const steer = vi.spyOn(h.handle, 'steer');
    const generation = vi.spyOn(h.session, 'getTurnGeneration').mockReturnValue(1);
    try {
      await expect(h.session.steer('App-authored text', {
        beforeProviderStart: async () => {
          await Promise.resolve();
          if (change === 'ended') h.setTurnRunning(false);
          else if (change === 'replaced') generation.mockReturnValue(2);
          else if (change === 'revoked') throw new Error('MCP_APP_CARD_UNAVAILABLE');
          else await h.session.close();
        },
      })).rejects.toThrow(change === 'closed' ? 'closed' : change === 'revoked' ? 'MCP_APP_CARD_UNAVAILABLE' : 'has no active turn to steer');
      expect(steer).not.toHaveBeenCalled();
    } finally {
      generation.mockRestore();
      await h.session.close();
    }
  });
});

describe("Host per-turn settings refresh", () => {
  it("refreshes each accepted turn, skips concurrent sends and releases failed reservations", async () => {
    const h = createControllableHandle();
    const send = vi.spyOn(h.handle, "send");
    const prepare = vi.fn(async () => {});
    const session = makeSession(h.handle, "codex", prepare);
    try {
      prepare.mockRejectedValueOnce(new Error("Account changed"));
      await expect(session.send("blocked")).rejects.toThrow("Account changed");
      expect(send).not.toHaveBeenCalled();
      await session.send("first");
      expect(prepare).toHaveBeenCalledTimes(2);
      await expect(session.send("concurrent")).rejects.toThrow();
      expect(prepare).toHaveBeenCalledTimes(2);
      await h.emit({ type: "done", data: {} } as AgentEvent);
      await session.send("next");
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(prepare).toHaveBeenLastCalledWith(session, expect.any(AbortSignal));
    } finally {
      await session.close();
    }
  });

  it("fences unsolicited startup terminals arriving while the first send awaits onAccepted", async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle, "claude-code");
    const seen: AgentEvent[] = [];
    const terminals: number[] = [];
    session.onEvent((event) => seen.push({ ...event }));
    session.setTurnLifecycleObserver({
      beforeProviderStart() {},
      onUndispatched() {},
      onTerminal({ turnGeneration }) {
        terminals.push(turnGeneration);
      },
    });
    let releaseAccepted!: () => void;
    const acceptedGate = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });

    try {
      const sending = session.send("scheduled prompt", {
        origin: SCHED_ORIGIN,
        onAccepted: () => acceptedGate,
      });
      await vi.waitFor(() => expect(session.getTurnGeneration()).toBe(1));

      await h.emit({ type: "session_id", data: "sdk-resumed-1", source: "claude-code" });
      await h.emit({ type: "status", data: { status: "Done", isRunning: false }, source: "claude-code" });
      await h.emit({ type: "done", data: {}, source: "claude-code" });

      expect(seen.some((event) => event.type === "done")).toBe(false);
      expect(
        seen.some(
          (event) =>
            event.type === "status" &&
            (event.data as { isRunning?: unknown } | undefined)?.isRunning === false,
        ),
      ).toBe(false);
      const sidEvent = seen.find((event) => event.type === "session_id");
      expect(sidEvent?.sessionTurnGeneration).toBe(0);
      expect(sidEvent?.turnOrigin).toBeUndefined();
      expect(terminals).toEqual([]);
      expect(session.getObservedCurrentTurnTerminal()).toEqual({ kind: "none" });

      releaseAccepted();
      await expect(sending).resolves.toEqual({ accepted: true });

      await h.emit({ type: "text", data: { text: "real reply", isFinal: false }, source: "claude-code" });
      await h.emit({ type: "done", data: {}, source: "claude-code" });

      const reply = seen.find((event) => event.type === "text");
      const done = seen.find((event) => event.type === "done");
      expect(reply?.sessionTurnGeneration).toBe(1);
      expect(reply?.turnOrigin).toEqual(SCHED_ORIGIN);
      expect(done?.sessionTurnGeneration).toBe(1);
      expect(done?.turnOrigin).toEqual(SCHED_ORIGIN);
      expect(terminals).toEqual([1]);
      expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: "done", generation: 1 });
    } finally {
      await session.close();
    }
  });

  it("settles an unsettled prior turn during pre-dispatch reservation without polluting the next turn", async () => {
    const h = createControllableHandle();
    const session = makeSession(h.handle, "claude-code");
    const seen: AgentEvent[] = [];
    const terminals: Array<{ turnGeneration: number; isCurrentGeneration: boolean }> = [];
    session.onEvent((event) => seen.push({ ...event }));
    session.setTurnLifecycleObserver({
      beforeProviderStart() {},
      onUndispatched() {},
      onTerminal({ turnGeneration, isCurrentGeneration }) {
        terminals.push({ turnGeneration, isCurrentGeneration });
      },
    });
    let releaseAccepted!: () => void;
    const acceptedGate = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });

    try {
      await expect(session.send("first")).resolves.toEqual({ accepted: true });
      h.setTurnRunning(false);

      const secondSend = session.send("second", {
        origin: SCHED_ORIGIN,
        onAccepted: () => acceptedGate,
      });
      await vi.waitFor(() => expect(session.getTurnGeneration()).toBe(2));

      await h.emit({ type: "done", data: { turn: 1 }, source: "claude-code" });
      await h.emit({ type: "done", data: { turn: "dup" }, source: "claude-code" });

      const priorDones = seen.filter((event) => event.type === "done");
      expect(priorDones).toHaveLength(1);
      expect(priorDones[0]?.sessionTurnGeneration).toBe(1);
      expect(priorDones[0]?.turnOrigin).toBeUndefined();
      expect(terminals).toEqual([{ turnGeneration: 1, isCurrentGeneration: false }]);
      expect(session.getObservedCurrentTurnTerminal()).toEqual({ kind: "none" });

      releaseAccepted();
      await expect(secondSend).resolves.toEqual({ accepted: true });

      await h.emit({ type: "done", data: { turn: 2 }, source: "claude-code" });

      const allDones = seen.filter((event) => event.type === "done");
      expect(allDones).toHaveLength(2);
      expect(allDones[1]?.sessionTurnGeneration).toBe(2);
      expect(allDones[1]?.turnOrigin).toEqual(SCHED_ORIGIN);
      expect(terminals).toEqual([
        { turnGeneration: 1, isCurrentGeneration: false },
        { turnGeneration: 2, isCurrentGeneration: true },
      ]);
      expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: "done", generation: 2 });
    } finally {
      await session.close();
    }
  });
});
