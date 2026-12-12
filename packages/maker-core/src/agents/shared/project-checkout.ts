import { AUTO_REVIEW_SOURCE_CONTENT, type AgentSessionHandle, type SendOptions, type StartSessionOptions } from '../base-agent.js';
import type { UserMessage } from '../../types/common.js';
import { ERROR_DRAIN_COMPLETE, isTerminalAgentErrorEvent, type AgentEvent, type InteractionResolver } from '../../types/events.js';

type ProjectQuery = NonNullable<StartSessionOptions['imProjectQuery']>;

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
  const note = 'The project is pinned to Git commit ' + snapshot.commit +
    '. Use cindy_project_query with snapshot_list, snapshot_read or snapshot_search to inspect this commit. ' +
    'Files are not checked out yet. Do not inspect a parent directory or another version. ' +
    'For edits, builds or tests call cindy_request_worktree and end this turn immediately. ' +
    'Cindy then continues this request in an isolated checkout. Do not claim completion before that.';
  let activeInitial = initial;
  let current = initial;
  let resolver: InteractionResolver | undefined;
  let pending: { message: UserMessage; opts?: SendOptions; abort: AbortController } | undefined;
  const changes: Partial<StartSessionOptions> = {};
  const setters = new Set(['setPermissionMode', 'setPlanMode', 'setEffort', 'setFastMode', 'setThinkingEnabled', 'setModel']);
  const updates = new Set<Promise<void>>();
  let switching = false;
  let reopening = false;
  let initialClosed = false;
  let needsReopen = false;
  let queuedInitial: AgentSessionHandle | undefined;
  let retryWaiter: ((nextInitial: AgentSessionHandle | null) => void) | undefined;
  let reopenPromise: Promise<unknown> | undefined;
  function recordChange(key: string, args: unknown[]) {
    if (key === 'setPermissionMode') changes.permissionMode = args[0] as StartSessionOptions['permissionMode'];
    if (key === 'setPlanMode') changes.planMode = args[0] as boolean;
    if (key === 'setThinkingEnabled') changes.thinkingEnabled = args[0] as boolean;
    if (key === 'setEffort') changes.effort = args[0] as StartSessionOptions['effort'];
    if (key === 'setFastMode') changes.fastMode = args[0] as StartSessionOptions['fastMode'];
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
    if (needsReopen) {
      recordChange(key, args);
      return Promise.resolve();
    }
    const operation = method.apply(activeInitial, args).then(() => recordChange(key, args));
    updates.add(operation);
    return operation.finally(() => updates.delete(operation));
  }
  let closed = false;
  const events = async function* (): AsyncGenerator<AgentEvent> {
    let loopHandle: AgentSessionHandle | null = activeInitial;
    while (loopHandle && !closed) {
      for await (const event of loopHandle.events()) {
        const input = pending;
        if (!input || event.turnScope === 'background' || event.turnContinuationId !== undefined) {
          yield event;
          continue;
        }
        if (isTerminalAgentErrorEvent(event)) {
          pending = undefined;
          query.requested = false;
        }
        const data = event.data as { isRunning?: boolean } | null;
        if (query.requested && event.type === 'status' && data?.isRunning === false) continue;
        if (event.type !== 'done') {
          yield event;
          continue;
        }
        if (!query.requested || closed || input.abort.signal.aborted || input.opts?.signal?.aborted ||
            checkoutCancelled(data)) {
          pending = undefined;
          query.requested = false;
          yield event;
          continue;
        }
        switching = true;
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
          await Promise.all(updates);
          signal.throwIfAborted();
          handleClosedForSwitch = true;
          await activeInitial.close({ reason: 'navigation' });
          initialClosed = true;
          signal.throwIfAborted();
          await snapshot.activate(signal);
          activatedCheckout = true;
          signal.throwIfAborted();
          const resumed = await resume(activeInitial, signal, changes);
          next = resumed;
          current = resumed;
          if (closed || signal.aborted) {
            next = undefined;
            await resumed.close({ reason: 'navigation' });
            signal.throwIfAborted();
          }
          if (resolver) resumed.setInteractionResolver(resolver);
          snapshot.activated = true;
          if (resumed.id && resumed.id !== activeInitial.id) yield { type: 'session_id', data: resumed.id, source: event.source };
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
          if (next) await next.close({ reason: 'navigation' }).catch(() => undefined);
          query.requested = false;
          const retryableBeforeActivation = !closed && !activatedCheckout && (!handleClosedForSwitch || Boolean(reopen));
          if (!closed) {
            if (signal.aborted) {
              yield { ...event, data: { cancelled: true } };
            } else {
              const failureEvent: AgentEvent = {
                type: 'error',
                source: event.source,
                data: {
                  message: 'Unable to continue in an isolated checkout. ' + (error instanceof Error ? error.message : String(error)),
                },
              };
              if (retryableBeforeActivation) Object.defineProperty(failureEvent, ERROR_DRAIN_COMPLETE, { value: true });
              yield failureEvent;
            }
          }
          if (!retryableBeforeActivation) return;
          if (handleClosedForSwitch) {
            initialClosed = true;
            current = activeInitial;
            needsReopen = true;
            parkedForRetry = true;
          }
        } finally {
          pending = undefined;
          switching = false;
          input.opts?.signal?.removeEventListener('abort', abort);
        }
        if (parkedForRetry) break;
        if (!handleClosedForSwitch) continue;
        yield* current.events();
        return;
      }
      if (queuedInitial) {
        loopHandle = closed ? null : queuedInitial;
        queuedInitial = undefined;
        continue;
      }
      if (!needsReopen || closed) break;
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
        if (!needsReopen) current.setInteractionResolver(next);
      };
      if (key === 'send' && !snapshot.activated) return async (message: UserMessage, opts?: SendOptions) => {
        if (switching || reopening || closed) throw new Error('Project checkout in progress');
        let target = current;
        if (needsReopen) {
          if (!reopen) throw new Error('Project checkout closed');
          opts?.signal?.throwIfAborted();
          reopening = true;
          const opening = reopen(activeInitial, changes);
          reopenPromise = opening;
          try {
            const reopened = await opening;
            if (closed || opts?.signal?.aborted) {
              await reopened.close({ reason: 'navigation' }).catch(() => undefined);
              opts?.signal?.throwIfAborted();
              throw new Error('Project checkout in progress');
            }
            activeInitial = reopened;
            current = reopened;
            target = reopened;
            initialClosed = false;
            needsReopen = false;
            if (resolver) reopened.setInteractionResolver(resolver);
            const wake = retryWaiter;
            retryWaiter = undefined;
            if (wake) wake(reopened);
            else queuedInitial = reopened;
          } finally {
            reopening = false;
            if (reopenPromise === opening) reopenPromise = undefined;
          }
        }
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
      if (key === 'steer' && (switching || reopening || needsReopen)) return async () => { throw new Error('Project checkout in progress'); };
      if (key === 'requestGracefulStop' && (switching || reopening || needsReopen)) return async () => {
        pending?.abort.abort();
        if (current !== activeInitial && !needsReopen) await current.abort();
      };
      if (key === 'abort') return async () => {
        pending?.abort.abort();
        if (!needsReopen && (!switching || current !== activeInitial)) await current.abort();
      };
      if (key === 'hasPendingHostOperation') return () => switching || reopening || (!needsReopen && !!current.hasPendingHostOperation?.());
      if (key === 'close' || (key === 'detach' && current.detach)) return async (...args: Parameters<AgentSessionHandle['close']>) => {
        closed = true;
        needsReopen = false;
        pending?.abort.abort();
        retryWaiter?.(null);
        retryWaiter = undefined;
        await reopenPromise?.catch(() => undefined);
        const queued = queuedInitial;
        queuedInitial = undefined;
        if (queued) await queued.close(...args).catch(() => undefined);
        if (initialClosed && current === activeInitial) return;
        await (key === 'detach' && current.detach ? current.detach(...args) : current.close(...args));
      };
      const value = Reflect.get(current, key, current);
      if (current === activeInitial && typeof value === 'function' && typeof key === 'string' && setters.has(key)) {
        return (...args: unknown[]) => update(key, value, args);
      }
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });
}
