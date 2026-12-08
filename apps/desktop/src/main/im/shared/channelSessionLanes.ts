import type { TurnPermissionPolicy } from '@cindy/maker-core';

import type { ImMessageOrigin } from '../../../shared/imMessageSource';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { ownerScopedPath } from '../../ownerContext.js';
import type { ImChannelNoteSource } from './channelNote';
import { isGuestTurnAuthority } from './channelToolPolicy';

const log = desktopMakerLogger.child('channel-shared-sessions');

export const SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE =
  'Cannot safely clear the account memory index from this shared session before sending; please retry.';

export class SharedMemoryScrubBlockedError extends Error {
  readonly code = 'PRECONDITION_FAILED' as const;

  constructor(message = SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE) {
    super(message);
    this.name = 'SharedMemoryScrubBlockedError';
  }
}

const MAX_ENTRIES = 16_384;

interface SharedSessionsFile {
  sessions: string[];
  cleanNativeSessions?: string[];
}

function normalizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(-MAX_ENTRIES);
}

function normalize(raw: unknown): SharedSessionsFile {
  const obj = raw && typeof raw === 'object' ? (raw as { sessions?: unknown; cleanNativeSessions?: unknown }) : undefined;
  const sessions = normalizeIds(obj?.sessions);
  const sessionSet = new Set(sessions);
  return {
    sessions,
    cleanNativeSessions: normalizeIds(obj?.cleanNativeSessions).filter((id) => sessionSet.has(id)),
  };
}

function appendBounded(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids] : [...ids, id].slice(-MAX_ENTRIES);
}

const store = createOverrideSettingsFile<SharedSessionsFile>({
  filePath: () => ownerScopedPath('channel-shared-sessions.json'),
  defaults: { sessions: [], cleanNativeSessions: [] },
  normalize,
  log,
  label: 'channel-shared-sessions',
  maxBytes: 1_048_576,
  preserveUnreadableFile: true,
});

export function isSharedChannelTurn(turn: {
  channelNoteSource?: Pick<ImChannelNoteSource, 'chatKind'>;
  messageOrigin?: Pick<ImMessageOrigin, 'chat'>;
  turnPermissionPolicy?: Pick<TurnPermissionPolicy, 'autoReviewContext'>;
}): boolean {
  const authority = turn.turnPermissionPolicy?.autoReviewContext;
  return turn.channelNoteSource?.chatKind === 'group'
    || turn.messageOrigin?.chat?.kind === 'group'
    || authority?.source === 'group'
    || isGuestTurnAuthority(authority);
}

const notedThisProcess = new Set<string>();
const persistedSharedThisProcess = new Set<string>();
const persistedCleanThisProcess = new Set<string>();
let ledgerWriteTail: Promise<void> = Promise.resolve();

function enqueueLedgerWrite(task: () => Promise<void>): Promise<void> {
  const run = ledgerWriteTail.then(task, task);
  ledgerWriteTail = run.then(() => undefined, () => undefined);
  return run;
}

function readState(): SharedSessionsFile {
  store.invalidateIfChanged();
  return store.read();
}

function readSessions(): string[] {
  return readState().sessions;
}

export function isSharedChannelSession(sessionId: string): boolean {
  if (!sessionId) return false;
  if (notedThisProcess.has(sessionId)) return true;
  try {
    return readSessions().includes(sessionId);
  } catch (error) {
    log.warn('channel shared sessions unreadable; withholding the account memory index', {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function noteSharedChannelSession(sessionId: string): Promise<void> {
  if (!sessionId) return;
  notedThisProcess.add(sessionId);
  try {
    await enqueueLedgerWrite(async () => {
      const file = ownerScopedPath('channel-shared-sessions.json');
      const persistedKey = `${file}\n${sessionId}`;
      if (persistedSharedThisProcess.has(persistedKey)) return;
      await store.updateAtomic((current) => {
        if (current.value.sessions.includes(sessionId)) return null;
        const sessions = appendBounded(current.value.sessions, sessionId);
        const sessionSet = new Set(sessions);
        const cleanNativeSessions = (current.value.cleanNativeSessions ?? []).filter((id) => sessionSet.has(id));
        return { sessions, cleanNativeSessions };
      });
      persistedSharedThisProcess.add(persistedKey);
    });
  } catch (error) {
    log.warn('channel shared session could not be saved; it holds until this app restarts', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const startedWithAccountIndex = new Set<string>();
const cleanNativeThisProcess = new Set<string>();

export function isNativeSessionCleanOfAccountIndex(sessionId: string): boolean {
  if (!sessionId) return false;
  if (cleanNativeThisProcess.has(sessionId)) return true;
  try {
    return (readState().cleanNativeSessions ?? []).includes(sessionId);
  } catch {
    return false;
  }
}

export async function noteSessionStartAccountIndex(
  sessionId: string,
  included: boolean,
  options?: { resumed?: boolean; shared?: boolean },
): Promise<void> {
  if (!sessionId) return;
  if (included) {
    startedWithAccountIndex.add(sessionId);
    cleanNativeThisProcess.delete(sessionId);
    return;
  }
  startedWithAccountIndex.delete(sessionId);
  if (options?.resumed || !options?.shared) return;
  notedThisProcess.add(sessionId);
  cleanNativeThisProcess.add(sessionId);
  try {
    await enqueueLedgerWrite(async () => {
      const file = ownerScopedPath('channel-shared-sessions.json');
      const persistedKey = `${file}\n${sessionId}`;
      if (persistedSharedThisProcess.has(persistedKey) && persistedCleanThisProcess.has(persistedKey)) return;
      await store.updateAtomic((current) => {
        const hasSession = current.value.sessions.includes(sessionId);
        const hasClean = (current.value.cleanNativeSessions ?? []).includes(sessionId);
        if (hasSession && hasClean) return null;
        const sessions = appendBounded(current.value.sessions, sessionId);
        const sessionSet = new Set(sessions);
        const cleanNativeSessions = appendBounded(
          (current.value.cleanNativeSessions ?? []).filter((id) => sessionSet.has(id)),
          sessionId,
        );
        return { sessions, cleanNativeSessions };
      });
      persistedSharedThisProcess.add(persistedKey);
      persistedCleanThisProcess.add(persistedKey);
    });
  } catch (error) {
    log.warn('shared session clean state could not be saved; it holds until this app restarts', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function isNotedSharedChannelSessionInProcess(sessionId: string): boolean {
  return Boolean(sessionId) && notedThisProcess.has(sessionId);
}

export function sharedSessionCarriesAccountIndex(sessionId: string, isShared?: boolean): boolean {
  return startedWithAccountIndex.has(sessionId) && (isShared === true || isSharedChannelSession(sessionId));
}

export function sharedNativeSessionNeedsAccountIndexScrub(
  sessionId: string,
  row: { agentKind: string; sdkSessionId?: string | null; remoteHostId?: string | null },
  isSharedTask = false,
): boolean {
  if (!sessionId || !row.sdkSessionId || row.remoteHostId) return false;
  if (row.agentKind !== 'acp' && row.agentKind !== 'codex') return false;
  if (!isSharedTask && !isSharedChannelSession(sessionId)) return false;
  return startedWithAccountIndex.has(sessionId) || !isNativeSessionCleanOfAccountIndex(sessionId);
}

export function forgetNotedChannelSessionsForTest(): void {
  notedThisProcess.clear();
  persistedSharedThisProcess.clear();
  persistedCleanThisProcess.clear();
  startedWithAccountIndex.clear();
  cleanNativeThisProcess.clear();
}
