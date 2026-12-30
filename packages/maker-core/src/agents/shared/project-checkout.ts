import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_REASON } from '@cindy/maker-shared/worktree-paths';
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  TurnDispatchRejectedError,
  type AgentSessionHandle,
  type SendOptions,
  type StartSessionOptions,
  type TurnContinuationCancellationReason,
  type TurnContinuationState,
} from '../base-agent.js';
import { matchEngineKind, type UserMessage } from '../../types/common.js';
import { ERROR_DRAIN_COMPLETE, isTerminalAgentErrorEvent, type AgentEvent, type InteractionResolver } from '../../types/events.js';
import { SNAPSHOT_TASK_ACTIONS } from './snapshot-checkout-text.js';

type ProjectQuery = NonNullable<StartSessionOptions['imProjectQuery']>;

export function assertRecoveredProjectOwner(snapshot: NonNullable<ProjectQuery['snapshot']>): void {
  if (snapshot.recoveredProject?.root && snapshot.isOwnerTurn?.() !== true) {
    throw new TurnDispatchRejectedError('Reading the current project requires the task owner');
  }
}

function withNote(message: UserMessage, note: string): UserMessage {
  return {
    ...message,
    content: typeof message.content === 'string' ? note + '\n\n' + message.content
      : [{ type: 'text', text: note + '\n\n' }, ...message.content],
  };
}

function checkoutCancelled(data: unknown): boolean {
  const end = data as {
    cancelled?: boolean; aborted?: boolean; is_error?: boolean; reason?: string; silentStop?: boolean;
    subtype?: string; status?: string; raw?: { status?: string };
  } | null;
  const stopped = ['cancelled', 'canceled', 'failed', 'interrupted', 'aborted', 'error'];
  return !!(end?.cancelled || end?.aborted || end?.is_error || end?.silentStop || end?.reason === 'stream_end' ||
    end?.subtype?.startsWith('error') || stopped.includes(end?.status ?? '') || stopped.includes(end?.raw?.status ?? ''));
}

export function withProjectCheckout(
  initial: AgentSessionHandle,
  query: ProjectQuery,
  resume: (previous: AgentSessionHandle, signal: AbortSignal, changes: Partial<StartSessionOptions>) => Promise<AgentSessionHandle>,
  beforeContinue?: (signal: AbortSignal) => Promise<void> | void,
  reopen?: (previous: AgentSessionHandle, changes: Partial<StartSessionOptions>) => Promise<AgentSessionHandle>,
): AgentSessionHandle {
  const snapshot = query.snapshot;
  if (!snapshot) return initial;
  const supportsExternalReadCheckout = matchEngineKind(initial.agentKind, {
    'claude-code': () => true,
    codex: () => true,
    pi: () => false,
    acp: () => false,
  });
  const readNote = snapshot.recoveredProject?.root
    ? 'The old worktree was removed. You may read the current files in the project directory ' +
      JSON.stringify(snapshot.recoveredProject.root) + ' using the scoped read tools. Do not change that directory. ' +
      'Snapshot queries and the new isolated checkout use commit ' + snapshot.commit +
      ', without uncommitted changes. Do not assume the old worktree or its changes are available. '
    : 'The project is pinned to Git commit ' + snapshot.commit +
    '. Use cindy_project_query with snapshot_list, snapshot_read or snapshot_search to inspect this commit. ' +
    'Use snapshot_log for local history, snapshot_show for changed files and snapshot_branches for containing local branches. ' +
    'These three accept optional sha (full lowercase hash of this commit or an ancestor). ' +
    'Files are not checked out yet. Read files only at the pinned commit. Do not inspect a parent directory. ';
  const note = snapshot.recoveredProject && !snapshot.recoveredProject.root
    ? readNote + 'Only the task owner can request an isolated checkout.'
    : readNote + 'For ' + SNAPSHOT_TASK_ACTIONS + ', call cindy_request_worktree. ' +
    'For requested plugin or web queries, try approved project queries first. If unavailable, follow the checkout tool description. Never bypass a denial. ' +
    (supportsExternalReadCheckout
      ? 'For a user-requested external read, try project queries first. Only if they cannot perform that read, call cindy_request_worktree with purpose external_read. ' +
        'After checkout, commands and network access still follow the current permissions. '
      : '') +
    'After a successful checkout request, end this turn immediately. ' +
    'Cindy then continues this request in an isolated checkout. Do not claim completion before that.';
  let activeInitial = initial;
  let reopenSource = initial;
  let current = initial;
  let resolver: InteractionResolver | undefined;
  let pending: { message: UserMessage; opts?: SendOptions; abort: AbortController } | undefined;
  const changes: Partial<StartSessionOptions> = {};
  const setters = new Set(['setPermissionMode', 'setPlanMode', 'setEffort', 'setFastMode', 'setThinkingEnabled', 'setModel', 'setExtraDirs', 'setWritableDirs']);
  const updates = new Set<Promise<void>>();
  let switching = false;
  let reopening = false;
  let initialClosed = false;
  let currentClosed = false;
  let reopenMode: 'readonly' | 'writable' | null = null;
  let queuedInitial: AgentSessionHandle | undefined;
  let retryWaiter: ((nextInitial: AgentSessionHandle | null) => void) | undefined;
  let reopenPromise: Promise<unknown> | undefined;
  let activeReopenAbort: AbortController | undefined;
  let pendingExtraDirsArgs: unknown[] | undefined;
  let pendingWritableDirsArgs: unknown[] | undefined;
  let emittedId = initial.id;
  let lastSource: AgentEvent['source'] | undefined;
  let nextContinuationId = 1_000_000;
  let pendingContinuationId: number | undefined;
  let activePromotionContinuationId: number | undefined;
  const checkoutContinuations = new Map<
    number,
    { state: TurnContinuationState; reason?: TurnContinuationCancellationReason }
  >();
  const retiredContinuationByHandle = new Map<AgentSessionHandle, number>();
  const checkoutContinuationListeners = new Set<
    (continuationId: number, state: TurnContinuationState, reason?: TurnContinuationCancellationReason) => void
  >();
  function isCheckoutInProgress() {
    return switching || activePromotionContinuationId !== undefined;
  }
  function ensurePendingContinuationId(): number {
    if (pendingContinuationId === undefined) {
      pendingContinuationId = nextContinuationId++;
      checkoutContinuations.set(pendingContinuationId, { state: 'active' });
    }
    return pendingContinuationId;
  }
  function clearPendingContinuation() {
    if (pendingContinuationId === undefined) return;
    checkoutContinuations.delete(pendingContinuationId);
    pendingContinuationId = undefined;
  }
  function cancelContinuation(id: number | undefined, reason: TurnContinuationCancellationReason) {
    if (id === undefined) return;
    const entry = checkoutContinuations.get(id);
    if (!entry || entry.state === 'cancelled') return;
    entry.state = 'cancelled';
    entry.reason = reason;
    for (const listener of checkoutContinuationListeners) {
      listener(id, 'cancelled', reason);
    }
  }
  function recordChange(key: string, args: unknown[]) {
    if (key === 'setPermissionMode') changes.permissionMode = args[0] as StartSessionOptions['permissionMode'];
    if (key === 'setPlanMode') changes.planMode = args[0] as boolean;
    if (key === 'setThinkingEnabled') changes.thinkingEnabled = args[0] as boolean;
    if (key === 'setEffort') changes.effort = args[0] as StartSessionOptions['effort'];
    if (key === 'setFastMode') changes.fastMode = args[0] as StartSessionOptions['fastMode'];
    if (key === 'setExtraDirs') {
      changes.extraDirs = args[0] as StartSessionOptions['extraDirs'];
      pendingExtraDirsArgs = args;
    }
    if (key === 'setWritableDirs') {
      changes.writableDirs = args[0] as StartSessionOptions['writableDirs'];
      pendingWritableDirsArgs = args;
    }
    if (key === 'setModel') {
      const [model, opts] = args as Parameters<NonNullable<AgentSessionHandle['setModel']>>;
      changes.model = model;
      if (opts?.providerId !== undefined) changes.providerId = opts.providerId;
      if (opts?.effort !== undefined) changes.effort = opts.effort;
      if (opts?.thinkingEnabled !== undefined) changes.thinkingEnabled = opts.thinkingEnabled;
      if (opts?.contextWindowBudget !== undefined) changes.contextWindowBudget = opts.contextWindowBudget ?? undefined;
    }
  }
  function update(key: string, method: (...args: unknown[]) => Promise<void>, args: unknown[]) {
    if (switching || reopening || closed) return Promise.reject(new Error('Project checkout in progress'));
    if (reopenMode !== null) {
      recordChange(key, args);
      return Promise.resolve();
    }
    const operation = method.apply(activeInitial, args).then(() => recordChange(key, args));
    updates.add(operation);
    return operation.finally(() => updates.delete(operation));
  }
  const forwardedContinuationHandles = new WeakSet<AgentSessionHandle>();
  function attachContinuationForwarder(targetHandle: AgentSessionHandle) {
    if (forwardedContinuationHandles.has(targetHandle)) return;
    forwardedContinuationHandles.add(targetHandle);
    targetHandle.onTurnContinuationChange?.((continuationId, state, reason) => {
      for (const listener of checkoutContinuationListeners) {
        listener(continuationId, state, reason);
      }
    });
  }
  let closed = false;
  const events = async function* (): AsyncGenerator<AgentEvent> {
    let loopHandle: AgentSessionHandle | null = activeInitial;
    while (loopHandle && !closed) {
      attachContinuationForwarder(loopHandle);
      if (loopHandle.id && loopHandle.id !== emittedId && lastSource !== undefined) {
        emittedId = loopHandle.id;
        yield { type: 'session_id', data: loopHandle.id, source: lastSource };
      }
      for await (const event of loopHandle.events()) {
        lastSource = event.source;
        const input = pending;
        const data = event.data as { isRunning?: boolean } | null;
        if (!input || event.turnScope === 'background' || event.turnContinuationId !== undefined) {
          if (!input && event.turnScope !== 'background' && event.turnContinuationId === undefined &&
              event.type === 'status' && data?.isRunning === false && loopHandle !== current) {
            const retiredId = retiredContinuationByHandle.get(loopHandle);
            if (retiredId !== undefined) {
              yield { ...event, turnContinuationId: retiredId };
              continue;
            }
          }
          yield event;
          continue;
        }
        if (isTerminalAgentErrorEvent(event)) {
          clearPendingContinuation();
          pending = undefined;
          query.requested = false;
        }
        if (query.requested && event.type === 'status' && data?.isRunning === false) {
          yield { ...event, turnContinuationId: ensurePendingContinuationId() };
          continue;
        }
        if (event.type !== 'done') {
          yield event;
          continue;
        }
        if (!query.requested || closed || input.abort.signal.aborted || input.opts?.signal?.aborted ||
            checkoutCancelled(data)) {
          clearPendingContinuation();
          pending = undefined;
          query.requested = false;
          yield event;
          continue;
        }
        const continuationId = ensurePendingContinuationId();
        pendingContinuationId = undefined;
        activePromotionContinuationId = continuationId;
        retiredContinuationByHandle.set(loopHandle, continuationId);
        yield { ...event, turnContinuationId: continuationId };
        let release: (() => void) | undefined;
        const abort = () => input.abort.abort();
        const signal = input.abort.signal;
        input.opts?.signal?.addEventListener('abort', abort, { once: true });
        let next: AgentSessionHandle | undefined;
        let activatedCheckout = false;
        let handleClosedForSwitch = false;
        let parkedForRetry = false;
        try {
          yield { type: 'status', data: { status: 'Preparing isolated worktree', isRunning: true }, source: event.source };
          signal.throwIfAborted();
          release = await snapshot.acquireCheckoutLock?.(signal);
          signal.throwIfAborted();
          switching = true;
          await Promise.all(updates);
          signal.throwIfAborted();
          handleClosedForSwitch = true;
          currentClosed = true;
          await activeInitial.close({ reason: 'navigation' });
          initialClosed = true;
          signal.throwIfAborted();
          await snapshot.activate(signal);
          activatedCheckout = true;
          snapshot.activated = true;
          signal.throwIfAborted();
          const resumed = await resume(reopenSource, signal, changes);
          next = resumed;
          current = resumed;
          currentClosed = false;
          if (resumed.id && !resumed.id.startsWith('<')) reopenSource = resumed;
          if (closed || signal.aborted) {
            next = undefined;
            currentClosed = true;
            await resumed.close({ reason: 'navigation' });
            signal.throwIfAborted();
          }
          if (resolver) resumed.setInteractionResolver(resolver);
          if (resumed.id && resumed.id !== emittedId) {
            emittedId = resumed.id;
            yield { type: 'session_id', data: resumed.id, source: event.source };
          }
          signal.throwIfAborted();
          await beforeContinue?.(signal);
          signal.throwIfAborted();
          const followup = withNote(input.message, 'The isolated checkout is ready at the requested commit. ' +
            'Continue the pending user request below with normal project tools. Respect later instructions. ' +
            'Do not repeat actions already completed during the query.');
          await resumed.send(followup, {
            ...input.opts, signal, planMode: changes.planMode ?? input.opts?.planMode,
            messageUuid: undefined, retryTranscriptUserEntryId: undefined,
            onTranscriptUserEntry: undefined,
            [AUTO_REVIEW_SOURCE_CONTENT]: input.opts?.[AUTO_REVIEW_SOURCE_CONTENT] ?? input.message.content,
          });
        } catch (error) {
          retiredContinuationByHandle.delete(loopHandle);
          activePromotionContinuationId = undefined;
          if (next) {
            currentClosed = true;
            await next.close({ reason: 'navigation' }).catch(() => undefined);
          }
          query.requested = false;
          const retryable = !closed && (!handleClosedForSwitch || activatedCheckout || Boolean(reopen));
          if (!closed) {
            if (signal.aborted) {
              yield { ...event, data: { cancelled: true } };
            } else {
              const failureEvent: AgentEvent = {
                type: 'error',
                source: event.source,
                data: {
                  ...(error instanceof ReservationConflictError ? { reason: WORKTREE_RESERVATION_CONFLICT_REASON } : {}),
                  message: 'Unable to continue in an isolated checkout. ' + (error instanceof Error ? error.message : String(error)),
                },
              };
              if (retryable) Object.defineProperty(failureEvent, ERROR_DRAIN_COMPLETE, { value: true });
              yield failureEvent;
            }
          }
          if (!retryable) return;
          if (handleClosedForSwitch) {
            initialClosed = true;
            reopenMode = activatedCheckout ? 'writable' : 'readonly';
            current = reopenMode === 'writable' ? reopenSource : activeInitial;
            currentClosed = true;
            parkedForRetry = true;
          }
        } finally {
          clearPendingContinuation();
          activePromotionContinuationId = undefined;
          pending = undefined;
          switching = false;
          release?.();
          input.opts?.signal?.removeEventListener('abort', abort);
        }
        if (parkedForRetry) break;
        if (!handleClosedForSwitch) continue;
        attachContinuationForwarder(current);
        yield* current.events();
        return;
      }
      clearPendingContinuation();
      activePromotionContinuationId = undefined;
      if (queuedInitial) {
        loopHandle = closed ? null : queuedInitial;
        queuedInitial = undefined;
        continue;
      }
      if (reopenMode === null || closed) break;
      loopHandle = await new Promise<AgentSessionHandle | null>((resolve) => {
        retryWaiter = resolve;
      });
      retryWaiter = undefined;
    }
  };
  return new Proxy(initial, {
    get(_target, key) {
      if (key === 'events') return events;
      if (key === 'setInteractionResolver') return (next: InteractionResolver) => {
        resolver = next;
        if (reopenMode === null && !currentClosed) current.setInteractionResolver(next);
      };
      if (key === 'send' && (!snapshot.activated || reopenMode !== null)) return async (message: UserMessage, opts?: SendOptions) => {
        if (isCheckoutInProgress() || reopening || closed) throw new Error('Project checkout in progress');
        let target = current;
        let isWritableRetry = false;
        if (reopenMode !== null) {
          const mode = reopenMode;
          if (mode === 'readonly' && !reopen) throw new Error('Project checkout closed');
          opts?.signal?.throwIfAborted();
          reopening = true;
          const reopenAbort = new AbortController();
          const onAbort = () => reopenAbort.abort(opts?.signal?.reason);
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
          activeReopenAbort = reopenAbort;
          const opening = mode === 'writable' ? resume(reopenSource, reopenAbort.signal, changes) : reopen!(activeInitial, changes);
          reopenPromise = opening;
          let opened: AgentSessionHandle | undefined;
          try {
            opened = await opening;
            if (closed || reopenAbort.signal.aborted || opts?.signal?.aborted) {
              await opened.close({ reason: 'navigation' }).catch(() => undefined);
              opts?.signal?.throwIfAborted();
              throw new Error('Project checkout in progress');
            }
            if (resolver) opened.setInteractionResolver(resolver);
            if (pendingExtraDirsArgs && opened.setExtraDirs) {
              await (opened.setExtraDirs as (...a: unknown[]) => Promise<void>)(...pendingExtraDirsArgs);
            }
            if (pendingWritableDirsArgs && opened.setWritableDirs) {
              await (opened.setWritableDirs as (...a: unknown[]) => Promise<void>)(...pendingWritableDirsArgs);
            }
            pendingExtraDirsArgs = undefined;
            pendingWritableDirsArgs = undefined;
            if (closed || reopenAbort.signal.aborted || opts?.signal?.aborted) {
              await opened.close({ reason: 'navigation' }).catch(() => undefined);
              opts?.signal?.throwIfAborted();
              throw new Error('Project checkout in progress');
            }
            if (mode === 'readonly') activeInitial = opened;
            if (opened.id && !opened.id.startsWith('<')) reopenSource = opened;
            current = opened;
            target = opened;
            currentClosed = false;
            initialClosed = mode === 'writable';
            reopenMode = null;
            isWritableRetry = mode === 'writable';
            const wake = retryWaiter;
            retryWaiter = undefined;
            if (wake) wake(opened);
            else queuedInitial = opened;
          } catch (error) {
            if (opened && current !== opened) await opened.close({ reason: 'navigation' }).catch(() => undefined);
            throw error;
          } finally {
            reopening = false;
            activeReopenAbort = undefined;
            opts?.signal?.removeEventListener('abort', onAbort);
            if (reopenPromise === opening) reopenPromise = undefined;
          }
        }
        if (isWritableRetry || snapshot.activated) {
          await target.send(message, opts);
          return;
        }
        assertRecoveredProjectOwner(snapshot);
        clearPendingContinuation();
        query.requested = false;
        pending = { message, opts, abort: new AbortController() };
        if (opts && !opts[AUTO_REVIEW_SOURCE_CONTENT]) Object.defineProperty(opts, AUTO_REVIEW_SOURCE_CONTENT, { value: message.content });
        try {
          await target.send(withNote(message, note), opts);
        } catch (error) {
          pending = undefined;
          throw error;
        }
      };
      const checkoutTransitionActive = isCheckoutInProgress() || reopening || reopenMode !== null;
      if (key === 'steer' && checkoutTransitionActive) return async () => { throw new Error('Project checkout in progress'); };
      if (key === 'steer' && snapshot.recoveredProject?.root && !snapshot.activated) {
        return async (message: UserMessage, opts?: SendOptions) => {
          assertRecoveredProjectOwner(snapshot);
          await current.steer(message, opts);
        };
      }
      if (key === 'requestGracefulStop' && checkoutTransitionActive) return async () => {
        pending?.abort.abort();
        activeReopenAbort?.abort();
        if (current !== activeInitial && reopenMode === null && !currentClosed) await current.abort();
      };
      if (key === 'abort') return async () => {
        pending?.abort.abort();
        activeReopenAbort?.abort();
        if (reopenMode === null && !currentClosed && (!isCheckoutInProgress() || current !== activeInitial)) await current.abort();
      };
      if (key === 'isTurnRunning' || key === 'hasPendingHostOperation') {
        const currentMethod = key;
        return () => !closed && (
          isCheckoutInProgress() ||
          reopening ||
          pendingContinuationId !== undefined ||
          (reopenMode === null && !currentClosed && Boolean(current[currentMethod]?.()))
        );
      }
      if (key === 'isAwaitingBackgroundTasks') {
        return () => !closed && !isCheckoutInProgress() && !reopening && reopenMode === null && !currentClosed &&
          pendingContinuationId === undefined &&
          current.isAwaitingBackgroundTasks?.() === true;
      }
      if (key === 'beginTurnContinuationWait') return (continuationId?: number) => {
        if (continuationId !== undefined) {
          const entry = checkoutContinuations.get(continuationId);
          if (entry) return entry.state;
        }
        return current.beginTurnContinuationWait?.(continuationId) ?? null;
      };
      if (key === 'getTurnContinuationCancellationReason') return (continuationId: number) => {
        if (checkoutContinuations.has(continuationId)) return checkoutContinuations.get(continuationId)?.reason;
        return current.getTurnContinuationCancellationReason?.(continuationId);
      };
      if (key === 'onTurnContinuationChange') return (
        listener: (continuationId: number, state: TurnContinuationState, reason?: TurnContinuationCancellationReason) => void,
      ) => {
        attachContinuationForwarder(activeInitial);
        attachContinuationForwarder(current);
        checkoutContinuationListeners.add(listener);
        return () => checkoutContinuationListeners.delete(listener);
      };
      if (key === 'close' || (key === 'detach' && current.detach)) return async (...args: Parameters<AgentSessionHandle['close']>) => {
        closed = true;
        reopenMode = null;
        cancelContinuation(pendingContinuationId, 'user_stop');
        cancelContinuation(activePromotionContinuationId, 'user_stop');
        clearPendingContinuation();
        activePromotionContinuationId = undefined;
        pending?.abort.abort();
        activeReopenAbort?.abort();
        retryWaiter?.(null);
        retryWaiter = undefined;
        await reopenPromise?.catch(() => undefined);
        const queued = queuedInitial;
        queuedInitial = undefined;
        if (queued) await queued.close(...args).catch(() => undefined);
        if (currentClosed || (initialClosed && current === activeInitial)) return;
        currentClosed = true;
        await (key === 'detach' && current.detach ? current.detach(...args) : current.close(...args));
      };
      const value = Reflect.get(current, key, current);
      if (reopenMode === 'writable' && (key === 'setExtraDirs' || key === 'setWritableDirs')) {
        return (...args: unknown[]) => update(key, typeof value === 'function' ? value : async () => {}, args);
      }
      if ((current === activeInitial || reopenMode !== null) && typeof value === 'function' && typeof key === 'string' && setters.has(key)) {
        return (...args: unknown[]) => update(key, value, args);
      }
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });
}
