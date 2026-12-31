import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export const BOT_DM_THREAD_TOOLS = new Set(['ensure_dm_thread', 'list_dm_threads']);

type Thread = { sessionId: string; rootClientId: string; createdAt?: number };
type Request = { action: 'list' } | { action: 'ensure'; rootClientId: string }
  | { action: 'ensure'; summary: string; idempotencyKey: string };
type Result = ControlResult<
  { rootSessionId: string; threads: Thread[] } |
  { rootSessionId: string; thread: Thread; created: boolean }, string>;

export interface BotDmThreadCallbacks {
  sessionUrl?(id: string): string;
  canUse(context: LiziMcpSessionContext): Promise<boolean>;
  run(context: LiziMcpSessionContext, request: Request, signal?: AbortSignal): Promise<Result>;
}

export function registerBotDmThreadTools(registry: XdtHelperToolRegistry, callbacks: BotDmThreadCallbacks,
  context: () => LiziMcpSessionContext, sessionUrl: (id: string) => string): void {
  const run = async (request: Request, signal?: AbortSignal) => {
    let result: Result;
    try {
      result = await callbacks.run(context(), request, signal);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'PERMISSION_DENIED') {
        return errorPayload('PERMISSION_DENIED', 'Private conversation authority changed.');
      }
      return errorPayload('INTERNAL', 'The private topic operation failed. Retry with the same inputs.');
    }
    if (!result.ok) return errorPayload(result.errorCode, result.message);
    const project = (thread: Thread) => ({
      thread_session_id: thread.sessionId,
      root_session_id: result.rootSessionId,
      root_client_id: thread.rootClientId,
      session_url: sessionUrl(thread.sessionId),
      ...(thread.createdAt === undefined ? {} : { created_at: thread.createdAt }),
    });
    return 'threads' in result
      ? okPayload({ root_session_id: result.rootSessionId, threads: result.threads.map(project) })
      : okPayload({ ...project(result.thread), created: result.created });
  };

  registry.register({
    name: 'ensure_dm_thread',
    category: 'bots',
    description: 'Open or reuse a private topic in your own main conversation. Use root_client_id for an existing message, or pass summary and a stable idempotency_key together to post the summary and open its topic atomically. Reuse the same key and summary on retries. Use the returned thread_session_id with send_to_session.',
    inputShape: {
      root_client_id: z.string().regex(/^\S{1,256}$/).optional(),
      summary: z.string().trim().min(1).max(2000).optional(),
      idempotency_key: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
    },
    handler: async ({ root_client_id, summary, idempotency_key }, signal) => {
      if (root_client_id && !summary && !idempotency_key) return run({ action: 'ensure', rootClientId: root_client_id }, signal);
      if (!root_client_id && summary && idempotency_key) return run({ action: 'ensure', summary, idempotencyKey: idempotency_key }, signal);
      return errorPayload('INVALID_ARGS', 'Provide root_client_id, or provide both summary and idempotency_key.');
    },
  });
  registry.register({
    name: 'list_dm_threads',
    category: 'bots',
    description: 'List active private topics attached to messages in your own main conversation, including topics with no replies.',
    inputShape: {},
    handler: (_args, signal) => run({ action: 'list' }, signal),
  });
}
