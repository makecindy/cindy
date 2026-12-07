import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';

export interface SharedConversationMemoryOpts {
  workingDir?: string;
  projectDir?: string | null;
  workspaceKind?: string;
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
    noteStart?(sessionId: string, includesAccountIndex: boolean, options?: { resumed?: boolean }): void;
  },
): Promise<void> {
  const resumed = Boolean(opts.resumeSessionId);
  if (
    opts.makerMemoryEnabled === false
    || opts.makerMemoryIndexSnapshot !== undefined
    || opts.makerMemoryScopeKey?.startsWith('bot:')
    || !opts.workingDir
  ) {
    deps.noteStart?.(sessionId, false, { resumed });
    return;
  }
  if (!deps.isSharedSession(sessionId)) {
    deps.noteStart?.(sessionId, true, { resumed });
    return;
  }
  deps.noteStart?.(sessionId, false, { resumed });
  try {
    const memoryScopeProjectDir = opts.workspaceKind === 'dialogue' ? undefined : opts.projectDir;
    const scopeKey = opts.makerMemoryScopeKey
      ?? await resolveMemoryScopeKey(
        opts.workingDir,
        opts.remoteHostId ?? undefined,
        memoryScopeProjectDir ? { projectDir: memoryScopeProjectDir } : undefined,
      );
    opts.makerMemoryIndexSnapshot = await deps.manager.getPromptIndex(scopeKey, { withholdUser: true });
  } catch (error) {
    opts.makerMemoryIndexSnapshot = '';
    deps.warn('shared conversation memory index unavailable; starting without an index', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
