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
): Promise<(() => Promise<void>) | undefined> {
  const resumed = Boolean(opts.resumeSessionId);
  const disabledWithEmptySnapshot = !opts.remoteHostId
    && opts.makerMemoryEnabled === false
    && opts.makerMemoryIndexSnapshot === ''
    && opts.makerMemoryScopeKey === undefined;
  const noteWithoutAccountIndex = async (shared: boolean) => {
    await deps.noteStart?.(sessionId, false, { resumed, shared: shared && resumed });
    if (shared && !resumed && deps.noteStart) {
      return async () => { await deps.noteStart?.(sessionId, false, { resumed: false, shared: true }); };
    }
  };
  if (
    (opts.makerMemoryIndexSnapshot !== undefined && !disabledWithEmptySnapshot)
    || opts.makerMemoryScopeKey?.startsWith('bot:')
    || !opts.workingDir
  ) {
    await deps.noteStart?.(sessionId, false, { resumed, shared: false });
    return;
  }
  const shared = deps.isSharedSession(sessionId);
  if (opts.makerMemoryEnabled === false) {
    return noteWithoutAccountIndex(shared);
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
  return noteWithoutAccountIndex(true);
}
