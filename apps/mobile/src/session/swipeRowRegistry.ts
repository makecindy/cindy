import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { i18n } from '@/i18n';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  mobileSessionBulkPatch,
  type MobileSessionBulkPatch,
} from '@/session/sessionSelection';

export type SessionSwipeAction = 'pin' | 'unpin' | 'markUnread' | 'archive' | 'restore' | 'delete' | 'rename' | 'aiRename' | 'fork' | 'snooze' | 'wake';

export interface SessionOptionsContext {
  pinnedSection?: true;
  workingSection?: true;
}

export function sessionOptionsInboxMode(listInboxMode: boolean, context?: SessionOptionsContext): boolean {
  return listInboxMode && context?.pinnedSection !== true && context?.workingSection !== true;
}

export interface SwipeRowRegistry {
  onRowOpen(key: string, close: () => void, sessionId?: string): void;
  onRowClose(key: string): void;
  closeOpenRow(): boolean;
  captureSessionRowClose(sessionId: string, rowKey?: string): (() => void) | undefined;
}

export function createSwipeRowRegistry(): SwipeRowRegistry {
  let current: { key: string; close: () => void; sessionId?: string } | null = null;
  const closeOpenRow = () => {
    if (!current) return false;
    const { close } = current;
    current = null;
    close();
    return true;
  };
  return {
    onRowOpen(key, close, sessionId) {
      if (current && current.key !== key) current.close();
      current = { key, close, sessionId };
    },
    onRowClose(key) {
      if (current?.key === key) current = null;
    },
    closeOpenRow,
    captureSessionRowClose(sessionId, rowKey) {
      const entry = current;
      if (entry?.sessionId !== sessionId || (rowKey !== undefined && entry.key !== rowKey)) return;
      return () => {
        if (current === entry) closeOpenRow();
      };
    },
  };
}

export interface LatestWriteGuard {
  begin(
    key: string,
    fields: readonly string[],
    observeFields?: readonly string[],
  ): { isLatest(): boolean; markSettled(): void };
  advanceSnapshotFences(key: string, fields: readonly string[]): void;
  captureSnapshot(key: string, fields: readonly string[]): { staleFields(): string[] };
}

export function createLatestWriteGuard(): LatestWriteGuard {
  const seqs = new Map<string, number>();
  const snapshotFences = new Map<string, number>();
  const bumpSnapshotFences = (slots: readonly string[]) => {
    for (const slot of slots) {
      snapshotFences.set(slot, (snapshotFences.get(slot) ?? 0) + 1);
    }
  };
  return {
    begin(key, fields, observeFields = []) {
      const mine = fields.map((field) => {
        const slot = `${key} ${field}`;
        const seq = (seqs.get(slot) ?? 0) + 1;
        seqs.set(slot, seq);
        return [slot, seq] as const;
      });
      const mineSlots = mine.map(([slot]) => slot);
      bumpSnapshotFences(mineSlots);
      const observed = observeFields.map((field) => {
        const slot = `${key} ${field}`;
        return [slot, seqs.get(slot)] as const;
      });
      let settled = false;
      return {
        isLatest: () => [...mine, ...observed].every(([slot, seq]) => seqs.get(slot) === seq),
        markSettled: () => {
          if (settled) return;
          settled = true;
          bumpSnapshotFences(mineSlots);
        },
      };
    },
    advanceSnapshotFences(key, fields) {
      bumpSnapshotFences(fields.map((field) => `${key} ${field}`));
    },
    captureSnapshot(key, fields) {
      const captured = fields.map((field) => {
        const slot = `${key} ${field}`;
        return [field, slot, snapshotFences.get(slot)] as const;
      });
      return {
        staleFields: () => captured
          .filter(([, slot, seq]) => snapshotFences.get(slot) !== seq)
          .map(([field]) => field),
      };
    },
  };
}

export function pickWriteFields<T extends object>(
  source: T,
  fields: readonly string[],
  floorUpdatedAt?: string | null,
): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in source) out[field] = (source as Record<string, unknown>)[field];
  }
  const nextUpdatedAt = (source as Record<string, unknown>)['updatedAt'];
  if (typeof nextUpdatedAt === 'string' && (!floorUpdatedAt || nextUpdatedAt > floorUpdatedAt)) {
    out['updatedAt'] = nextUpdatedAt;
  }
  return out as Partial<T>;
}

export interface SessionWriteQueue {
  enqueue<T>(key: string, fields: readonly string[], task: () => Promise<T>): Promise<T>;
}

export function createSessionWriteQueue(): SessionWriteQueue {
  const tails = new Map<string, Promise<unknown>>();
  return {
    enqueue<T>(key: string, fields: readonly string[], task: () => Promise<T>): Promise<T> {
      const slots = fields.map((field) => `${key} ${field}`);
      const prior = Promise.allSettled(slots.map((slot) => tails.get(slot) ?? Promise.resolve()));
      const next = prior.then(task);
      const shadow = next.then(() => undefined, () => undefined);
      for (const slot of slots) tails.set(slot, shadow);
      return next;
    },
  };
}

export interface PendingWriteTracker {
  track(key: string, fields: readonly string[]): () => boolean;
  filterPatch<T extends Record<string, unknown>>(
    key: string,
    patch: T,
    localRow?: Record<string, unknown> | null,
  ): Partial<T>;
  consumeMaskedPush(key: string, fields: readonly string[]): boolean;
  pendingFields(key: string): string[];
  noteMaskedValue(key: string, field: string, incoming: unknown, local: unknown): void;
}

function sameTrackedValue(incoming: unknown, local: unknown): boolean {
  if (Object.is(incoming, local)) return true;
  if (Array.isArray(incoming) && Array.isArray(local)) {
    return incoming.length === local.length
      && incoming.every((item, index) => Object.is(item, local[index]));
  }
  return false;
}

export function createPendingWriteTracker(): PendingWriteTracker {
  const counts = new Map<string, number>();
  const masked = new Set<string>();
  return {
    track(key, fields) {
      const slots = fields.map((field) => `${key} ${field}`);
      for (const slot of slots) counts.set(slot, (counts.get(slot) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return false;
        released = true;
        let droppedMasked = false;
        for (const slot of slots) {
          const next = (counts.get(slot) ?? 1) - 1;
          if (next <= 0) {
            counts.delete(slot);
            if (masked.delete(slot)) droppedMasked = true;
          } else {
            counts.set(slot, next);
          }
        }
        return droppedMasked;
      };
    },
    filterPatch<T extends Record<string, unknown>>(
      key: string,
      patch: T,
      localRow?: Record<string, unknown> | null,
    ): Partial<T> {
      const out: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(patch)) {
        const slot = `${key} ${field}`;
        if (counts.has(slot)) {
          if (!localRow || !sameTrackedValue(value, localRow[field])) masked.add(slot);
        } else {
          out[field] = value;
        }
      }
      return out as Partial<T>;
    },
    consumeMaskedPush(key, fields) {
      let hit = false;
      for (const field of fields) {
        const slot = `${key} ${field}`;
        if (masked.delete(slot)) hit = true;
      }
      return hit;
    },
    pendingFields(key) {
      const prefix = `${key} `;
      const fields: string[] = [];
      for (const slot of counts.keys()) {
        if (slot.startsWith(prefix)) fields.push(slot.slice(prefix.length));
      }
      return fields;
    },
    noteMaskedValue(key, field, incoming, local) {
      if (!sameTrackedValue(incoming, local)) masked.add(`${key} ${field}`);
    },
  };
}

export const SESSION_META_FIELDS = ['status', 'title', 'pinnedAt', 'snoozedUntil', 'snoozedAt', 'archivedAt'] as const;

export function writeGuardFields(patch: { status?: string | null; [key: string]: unknown }): string[] {
  if (patch.status === 'deleted' || patch.status === 'archived') return [...SESSION_META_FIELDS];
  return Object.keys(patch);
}

export async function retryPatchWhileLatest<T>(
  isLatest: () => boolean,
  send: (assertStillLatest: () => void) => Promise<T>,
  maxAttempts?: number,
): Promise<T | null> {
  const stale = new Error('stale session write superseded');
  const assertStillLatest = (): void => {
    if (!isLatest()) throw stale;
  };
  try {
    return await withTransientRemoteRetry(() => {
      assertStillLatest();
      return send(assertStillLatest);
    }, { maxAttempts });
  } catch (err) {
    if (err === stale || (isTransientRemoteError(err) && !isLatest())) return null;
    throw err;
  }
}

export function pinToggleAction(
  pinnedAt: string | null | undefined,
): { action: 'pin' | 'unpin'; label: string } {
  return pinnedAt
    ? { action: 'unpin', label: i18n.t('session.menu.unpin') }
    : { action: 'pin', label: i18n.t('session.menu.pin') };
}

export interface SessionActionMenuItem {
  action: SessionSwipeAction;
  label: string;
  destructive?: boolean;
}

export function statusToggleAction(
  status: string | null | undefined,
): { action: 'archive' | 'restore'; label: string } {
  return status === 'archived'
    ? { action: 'restore', label: i18n.t('session.menu.restore') }
    : { action: 'archive', label: i18n.t('session.menu.archive') };
}

export function buildSessionActionMenu(
  pinnedAt: string | null | undefined,
  status?: string | null,
  snooze?: { snoozedUntil?: string | null; snoozedAt?: string | null; userSendAt?: string | null },
  allowAiRename = false,
  allowFork = false,
  allowMarkUnread = false,
): SessionActionMenuItem[] {
  const pinToggle = pinToggleAction(pinnedAt);
  const statusToggle = statusToggleAction(status);
  return [
    { action: 'rename', label: i18n.t('session.menu.renameAction') },
    ...(allowAiRename ? [{ action: 'aiRename' as const, label: i18n.t('devices.list.renameSession.aiAction') }] : []),
    { action: pinToggle.action, label: pinToggle.label },
    ...(allowMarkUnread && status === 'active'
      ? [{ action: 'markUnread' as const, label: i18n.t('session.menu.markAsUnread') }]
      : []),
    ...(allowFork && status === 'active' ? [{ action: 'fork' as const, label: i18n.t('session.menu.fork') }] : []),
    ...(status !== 'archived' && snooze ? [
      { action: 'snooze' as const, label: i18n.t('devices.list.menu.inbox.snooze') },
      ...(taskSnoozeUntil(snooze) > Date.now() ? [{ action: 'wake' as const, label: i18n.t('devices.list.menu.inbox.wake') }] : []),
    ] : []),
    { action: statusToggle.action, label: statusToggle.label },
    { action: 'delete', label: i18n.t('session.menu.deleteConversation'), destructive: true },
  ];
}

export function swipeActionPatch(
  action: Exclude<SessionSwipeAction, 'rename' | 'aiRename' | 'fork' | 'snooze' | 'wake' | 'markUnread'>,
  now?: number,
): MobileSessionBulkPatch {
  return mobileSessionBulkPatch(action, now);
}
