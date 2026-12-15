import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';

export interface SharedConversationMemoryOpts {
  workingDir?: string;
  remoteHostId?: string | null;
  resumeSessionId?: string;
  makerMemoryEnabled?: boolean;
  makerMemoryScopeKey?: string;
  makerMemoryIndexSnapshot?: string;
}

export async function withholdAccountMemoryIndexInSharedConversation(
  sessionId: string,
  opts: SharedConversationMemoryOpts,
  deps: {
    isSharedSession(sessionId: string): boolean;
    manager: Pick<MakerMemoryManager, 'getPromptIndex'>;
    warn(message: string, fields?: Record<string, unknown>): void;
    noteStart?(
      sessionId: string,
      includesAccountIndex: boolean,
      options?: { resumed?: boolean; shared?: boolean },
    ): void | Promise<void>;
  },
): Promise<void> {
  const resumed = Boolean(opts.resumeSessionId);
  if (
    opts.makerMemoryIndexSnapshot !== undefined
    || opts.makerMemoryScopeKey?.startsWith('bot:')
    || !opts.workingDir
  ) {
    await deps.noteStart?.(sessionId, false, { resumed, shared: false });
    return;
  }
  const shared = deps.isSharedSession(sessionId);
  if (opts.makerMemoryEnabled === false) {
    await deps.noteStart?.(sessionId, false, { resumed, shared });
    return;
  }
  if (!shared) {
    await deps.noteStart?.(sessionId, true, { resumed, shared: false });
    return;
  }
  try {
    const scopeKey = opts.makerMemoryScopeKey
      ?? await resolveMemoryScopeKey(opts.workingDir, opts.remoteHostId ?? undefined);
    opts.makerMemoryIndexSnapshot = await deps.manager.getPromptIndex(scopeKey, { withholdUser: true });
  } catch (error) {
    opts.makerMemoryIndexSnapshot = '';
    deps.warn('shared conversation memory index unavailable; starting without an index', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await deps.noteStart?.(sessionId, false, { resumed, shared: true });
}
