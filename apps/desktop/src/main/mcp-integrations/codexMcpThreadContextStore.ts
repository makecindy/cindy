import { isDeepStrictEqual } from 'node:util';

import type { LiziMcpSessionContext } from '@cindy/mcps';

export interface CodexMcpThreadContextStore {
  registerThreadContext(threadId: string, ctx: LiziMcpSessionContext): void;
  unregisterThreadContext(threadId: string, expectedSessionInstanceId?: string): void;
  getContextForThreadId(threadId: string | undefined): LiziMcpSessionContext | undefined;
  getContextForSessionInstanceId(
    sessionInstanceId: string | undefined,
  ): LiziMcpSessionContext | undefined;
  registeredThreadCount(): number;
}

export function isSameCodexMcpSessionContext(
  left: LiziMcpSessionContext,
  right: LiziMcpSessionContext,
): boolean {
  return (
    left.sessionInstanceId === right.sessionInstanceId &&
    left.sessionId === right.sessionId &&
    left.agentKind === right.agentKind &&
    left.workingDir === right.workingDir &&
    left.remoteHostId === right.remoteHostId &&
    isDeepStrictEqual(left.vendorOptions, right.vendorOptions)
  );
}

export function createCodexMcpThreadContextStore(): CodexMcpThreadContextStore {
  const contextsByThread = new Map<string, LiziMcpSessionContext>();

  return {
    registerThreadContext(threadId, ctx) {
      contextsByThread.set(threadId, ctx);
    },

    unregisterThreadContext(threadId, expectedSessionInstanceId) {
      if (
        expectedSessionInstanceId !== undefined &&
        contextsByThread.get(threadId)?.sessionInstanceId !== expectedSessionInstanceId
      ) {
        return;
      }
      contextsByThread.delete(threadId);
    },

    getContextForThreadId(threadId) {
      if (!threadId) return undefined;
      return contextsByThread.get(threadId);
    },

    getContextForSessionInstanceId(sessionInstanceId) {
      if (!sessionInstanceId) return undefined;
      let match: LiziMcpSessionContext | undefined;
      for (const context of contextsByThread.values()) {
        if (context.sessionInstanceId !== sessionInstanceId) continue;
        if (match && !isSameCodexMcpSessionContext(match, context)) return undefined;
        match ??= context;
      }
      return match;
    },

    registeredThreadCount() {
      return contextsByThread.size;
    },
  };
}
