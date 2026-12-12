import { companionChatTarget } from '@/features/bots/companionChatTarget';

const MAX_ENTRIES = 50;

const SESSION_VIEW_PATH = /^\/cc-agent\/([^/]+)$/;
const NON_SESSION_SEGMENTS = new Set(['new', 'new-dialogue', 'scheduled', 'boot']);
const LOCAL_BOT_TARGET_RE = /^\/bots\/([^/?#]+)$/;
const GROUP_TARGET_RE = /^\/bots\/groups\/([^/?#]+)(?:\?conversationKind=direct)?$/;

export function sessionIdFromPathname(pathname: string): string | null {
  const match = SESSION_VIEW_PATH.exec(pathname);
  if (!match || NON_SESSION_SEGMENTS.has(match[1])) return null;
  return match[1];
}

export function browseTargetFromLocation(pathname: string, search = ''): string | null {
  return sessionIdFromPathname(pathname) ?? companionChatTarget(pathname, search);
}

export function localBotIdFromBrowseTarget(target: string): string | null {
  if (companionChatTarget(target) !== target) return null;
  const match = LOCAL_BOT_TARGET_RE.exec(target);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function botGroupIdFromBrowseTarget(target: string): string | null {
  const match = GROUP_TARGET_RE.exec(target);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export interface SessionBrowseSnapshot {
  ids: readonly string[];
  index: number;
}

export interface SessionBrowseHistory {
  record(sessionId: string): void;
  step(direction: -1 | 1): string | null;
  forget(sessionId: string): void;
  bindOwner(ownerKey: string): void;
  snapshot(): SessionBrowseSnapshot;
  subscribe(listener: () => void): () => void;
}

export function createSessionBrowseHistory(maxEntries = MAX_ENTRIES): SessionBrowseHistory {
  let state: SessionBrowseSnapshot = { ids: [], index: -1 };
  let ownerKey = '';
  const listeners = new Set<() => void>();
  const commit = (next: SessionBrowseSnapshot) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    record(sessionId) {
      if (state.ids[state.index] === sessionId) return;
      const ids = [...state.ids.slice(0, state.index + 1), sessionId];
      if (ids.length > maxEntries) ids.splice(0, ids.length - maxEntries);
      commit({ ids, index: ids.length - 1 });
    },
    step(direction) {
      const next = state.index + direction;
      if (next < 0 || next >= state.ids.length) return null;
      commit({ ids: state.ids, index: next });
      return state.ids[next];
    },
    forget(sessionId) {
      if (!state.ids.includes(sessionId)) return;
      const keptBefore = state.ids.slice(0, Math.max(0, state.index)).filter((id) => id !== sessionId).length;
      const ids = state.ids.filter((id) => id !== sessionId);
      commit({ ids, index: ids.length === 0 ? -1 : Math.min(keptBefore, ids.length - 1) });
    },
    bindOwner(nextOwnerKey) {
      if (nextOwnerKey === ownerKey) return;
      ownerKey = nextOwnerKey;
      if (state.ids.length === 0) return;
      commit({ ids: [], index: -1 });
    },
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const sessionBrowseHistory = createSessionBrowseHistory();
