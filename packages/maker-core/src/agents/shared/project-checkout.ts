import { AUTO_REVIEW_SOURCE_CONTENT, type AgentSessionHandle, type SendOptions, type StartSessionOptions } from '../base-agent.js';
import type { UserMessage } from '../../types/common.js';
import { isTerminalAgentErrorEvent, type AgentEvent, type InteractionResolver } from '../../types/events.js';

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
): AgentSessionHandle {
  const snapshot = query.snapshot;
  if (!snapshot) return initial;
  const note = 'The project is pinned to Git commit ' + snapshot.commit +
    '. Use cindy_project_query with snapshot_list, snapshot_read or snapshot_search to inspect this commit. ' +
    'Files are not checked out yet. Do not inspect a parent directory or another version. ' +
    'For edits, builds or tests call cindy_request_worktree and end this turn immediately. ' +
    'Cindy then continues this request in an isolated checkout. Do not claim completion before that.';
  let current = initial;
  let resolver: InteractionResolver | undefined;
  let pending: { message: UserMessage; opts?: SendOptions; abort: AbortController } | undefined;
  const changes: Partial<StartSessionOptions> = {};
  const setters = new Set(['setPermissionMode', 'setPlanMode', 'setEffort', 'setFastMode', 'setThinkingEnabled', 'setModel']);
  const updates = new Set<Promise<void>>();
  let switching = false;
  function update(key: string, method: (...args: unknown[]) => Promise<void>, args: unknown[]) {
    if (switching || closed) return Promise.reject(new Error('Project checkout in progress'));
    const operation = method.apply(initial, args).then(() => {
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
    });
    updates.add(operation);
    return operation.finally(() => updates.delete(operation));
  }
  let closed = false;
  const events = async function* (): AsyncGenerator<AgentEvent> {
    for await (const event of initial.events()) {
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
      try {
        yield { type: 'status', data: { status: 'Preparing isolated worktree', isRunning: true }, source: event.source };
        signal.throwIfAborted();
        await Promise.all(updates);
        signal.throwIfAborted();
        await initial.close({ reason: 'navigation' });
        signal.throwIfAborted();
        await snapshot.activate(signal);
        signal.throwIfAborted();
        const resumed = await resume(initial, signal, changes);
        next = resumed;
        current = resumed;
        if (closed || signal.aborted) {
          next = undefined;
          await resumed.close({ reason: 'navigation' });
          signal.throwIfAborted();
        }
        if (resolver) resumed.setInteractionResolver(resolver);
        snapshot.activated = true;
        if (resumed.id && resumed.id !== initial.id) yield { type: 'session_id', data: resumed.id, source: event.source };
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
        if (!closed) {
          if (signal.aborted) yield { ...event, data: { cancelled: true } };
          else yield { type: 'error', source: event.source, data: {
            message: 'Unable to continue in an isolated checkout. ' + (error instanceof Error ? error.message : String(error)),
          } };
        }
        return;
      } finally {
        pending = undefined;
        switching = false;
        input.opts?.signal?.removeEventListener('abort', abort);
      }
      yield* current.events();
      return;
    }
  };
  return new Proxy(initial, {
    get(_target, key) {
      if (key === 'events') return events;
      if (key === 'setInteractionResolver') return (next: InteractionResolver) => {
        resolver = next;
        current.setInteractionResolver(next);
      };
      if (key === 'send' && !snapshot.activated) return async (message: UserMessage, opts?: SendOptions) => {
        if (switching || closed) throw new Error('Project checkout in progress');
        query.requested = false;
        pending = { message, opts, abort: new AbortController() };
        if (opts && !opts[AUTO_REVIEW_SOURCE_CONTENT]) Object.defineProperty(opts, AUTO_REVIEW_SOURCE_CONTENT, { value: message.content });
        try {
          await current.send(withNote(message, note), opts);
        } catch (error) {
          pending = undefined;
          throw error;
        }
      };
      if (key === 'steer' && switching) return async () => { throw new Error('Project checkout in progress'); };
      if (key === 'requestGracefulStop' && switching) return async () => {
        pending?.abort.abort();
        if (current !== initial) await current.abort();
      };
      if (key === 'abort') return async () => {
        pending?.abort.abort();
        if (!switching || current !== initial) await current.abort();
      };
      if (key === 'hasPendingHostOperation') return () => switching || !!current.hasPendingHostOperation?.();
      if (key === 'close' || (key === 'detach' && current.detach)) return async (...args: Parameters<AgentSessionHandle['close']>) => {
        closed = true;
        pending?.abort.abort();
        await (key === 'detach' && current.detach ? current.detach(...args) : current.close(...args));
      };
      const value = Reflect.get(current, key, current);
      if (current === initial && typeof value === 'function' && typeof key === 'string' && setters.has(key)) {
        return (...args: unknown[]) => update(key, value, args);
      }
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });
}
