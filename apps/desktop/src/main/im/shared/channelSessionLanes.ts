import type { TurnPermissionPolicy } from '@cindy/maker-core';

import type { ImMessageOrigin } from '../../../shared/imMessageSource';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { ownerScopedPath } from '../../ownerContext.js';
import type { ImChannelNoteSource } from './channelNote';
import { isGuestTurnAuthority } from './channelToolPolicy';

const log = desktopMakerLogger.child('channel-shared-sessions');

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
  return {
    sessions: normalizeIds(obj?.sessions),
    cleanNativeSessions: normalizeIds(obj?.cleanNativeSessions),
  };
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

export function noteSharedChannelSession(sessionId: string): void {
  if (!sessionId || notedThisProcess.has(sessionId)) return;
  notedThisProcess.add(sessionId);
  try {
    const sessions = readSessions();
    if (sessions.includes(sessionId)) return;
    store.writePatch({ sessions: [...sessions, sessionId].slice(-MAX_ENTRIES) });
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

export function noteSessionStartAccountIndex(
  sessionId: string,
  included: boolean,
  options?: { resumed?: boolean },
): void {
  if (!sessionId) return;
  if (included) {
    startedWithAccountIndex.add(sessionId);
    cleanNativeThisProcess.delete(sessionId);
    try {
      const clean = readState().cleanNativeSessions ?? [];
      if (clean.includes(sessionId)) {
        store.writePatch({ cleanNativeSessions: clean.filter((id) => id !== sessionId) });
      }
    } catch {
    }
    return;
  }
  startedWithAccountIndex.delete(sessionId);
  if (options?.resumed) return;
  cleanNativeThisProcess.add(sessionId);
  try {
    const clean = readState().cleanNativeSessions ?? [];
    if (!clean.includes(sessionId)) {
      store.writePatch({ cleanNativeSessions: [...clean, sessionId].slice(-MAX_ENTRIES) });
    }
  } catch {
  }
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
  startedWithAccountIndex.clear();
  cleanNativeThisProcess.clear();
}
