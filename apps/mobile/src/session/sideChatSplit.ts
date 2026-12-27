import type { RemoteMessage, RemoteSession } from './types';

export function sideChatSplit(
  enabled: boolean,
  session: Pick<RemoteSession, 'source' | 'parentSessionId' | 'id'> | null,
  width: number,
  height: number,
  requested: number | null,
) {
  const parentId = session?.parentSessionId;
  if (!enabled || session?.source !== 'side-chat' || !parentId || parentId === session.id
    || width <= height || width < 600) return null;
  const bounds = { min: 280, max: width - 320 };
  const mainWidth = Math.min(bounds.max, Math.max(bounds.min, requested ?? Math.round(width * 0.6)));
  return { parentId, bounds, mainWidth, chatWidth: width - mainWidth };
}

export function visibleParentMessages(rows: readonly RemoteMessage[], parentId: string, clearedAt?: string | null, start = Number.NaN) {
  const cutoff = Date.parse(clearedAt ?? '');
  return rows.filter(row => row.sessionId === parentId
    && (!Number.isFinite(cutoff) || Date.parse(row.createdAt) > cutoff)
    && (!Number.isFinite(start) || Date.parse(row.createdAt) >= start));
}

export function sideChatTurnRunning(
  row: Pick<RemoteSession, 'activeTurnStartedAt' | 'lastTurnEndedAt'> | null,
  phase: string | undefined, running: boolean,
) {
  if (phase) return phase === 'running';
  return running || (row?.activeTurnStartedAt ?? 0) > (row?.lastTurnEndedAt ?? 0);
}

export interface SideChatPanelPreferences {
  selectedId?: string;
  pendingQuote?: { sourceId: string; text: string; createdAt: number };
  width?: number;
  expanded?: boolean;
  numbers?: ReadonlyMap<string, number>;
  lastNumber?: number;
  labels?: ReadonlyMap<string, string>;
  pinned?: ReadonlySet<string>;
}

export interface SideChatTab {
  row: RemoteSession;
  number: number;
  label: string;
  pinned: boolean;
}

export function buildSideChatTabs(
  parentId: string, rows: readonly RemoteSession[], current: RemoteSession | null,
  prefs: SideChatPanelPreferences, numbered: (index: number) => string,
): SideChatTab[] {
  const unique = new Map<string, RemoteSession>();
  for (const row of current ? [...rows, current] : rows) {
    if (row.source !== 'side-chat' || row.parentSessionId !== parentId || !row.id || row.id === parentId) continue;
    if (row.status === 'deleted') unique.delete(row.id);
    else if (!unique.has(row.id) || row === current || !row.pendingLocalCreation) unique.set(row.id, row);
  }
  const ordered = [...unique.values()].sort((a, b) =>
    (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.id.localeCompare(b.id));
  let serial = prefs.lastNumber ?? 0;
  const names = new Set(prefs.labels?.values());
  return ordered.map(row => {
    let number = prefs.numbers?.get(row.id);
    if (number === undefined) {
      do { number = ++serial; } while (names.has(numbered(number)));
    }
    return {
      row, number, label: prefs.labels?.get(row.id) || numbered(number),
      pinned: !!prefs.pinned?.has(row.id),
    };
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.number - b.number);
}

export function sideChatTabState(
  phase: string | undefined, running: boolean, attention: boolean, selected: boolean,
) {
  if (phase === 'needs-interaction') return 'waiting';
  if (phase === 'running' || running) return 'running';
  return !selected && attention ? 'unread' : 'idle';
}
