import { useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { BotGroupQuoteView } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import { BOT_GROUP_REJECTED_DRAFTS_PREFIX, durableOutboxRecordKey } from './durableOutbox';
import type { RemoteSerializedAttachment } from './types';

export type BotGroupRejectedDraftReason = 'SLOWMODE_LIMITED' | 'TOPIC_LOCKED';

export interface BotGroupRejectedPendingFile {
  uri?: string;
  fileKey?: string;
  name: string;
  mimeType?: string;
  kind: 'image' | 'file';
  size: number;
  slot?: number;
}

export interface BotGroupRejectedDraft {
  clientId: string;
  accountId: string;
  roomId: string;
  threadRootId?: string;
  reason: BotGroupRejectedDraftReason;
  text: string;
  title?: string;
  tracked?: BotGroupTrackedMention[];
  alsoSendToMain?: true;
  topicComposerOpen?: boolean;
  quote?: BotGroupQuoteView;
  attachments: RemoteSerializedAttachment[];
  attachmentSlots?: Record<string, number>;
  previews?: Record<string, string>;
  previewFileKeys?: Record<string, string>;
  pendingFiles?: BotGroupRejectedPendingFile[];
  createdAt: number;
  notified?: boolean;
  pendingOutboxRemoval?: true;
}

const STORAGE_PREFIX = BOT_GROUP_REJECTED_DRAFTS_PREFIX;

const byScope = new Map<string, BotGroupRejectedDraft[]>();
const visibleSnapshots = new Map<string, readonly BotGroupRejectedDraft[]>();
const EMPTY_REJECTED_DRAFTS: readonly BotGroupRejectedDraft[] = Object.freeze([]);
const unpublishedKeys = new Set<string>();
const pendingRemovalKeys = new Set<string>();
const hydratedScopes = new Set<string>();
const pendingHydrations = new Map<string, Promise<void>>();
const reconciledAccounts = new Set<string>();
const pendingAccountReconciles = new Map<string, Promise<void>>();
const writeChains = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function scopeKey(accountId: string, roomId: string, threadRootId?: string): string {
  return [accountId, roomId, threadRootId ?? 'main'].map(encodeURIComponent).join('/');
}

function draftKey(scope: string, clientId: string): string {
  return `${scope}\0${clientId}`;
}

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`;
}

function notify(): void {
  visibleSnapshots.clear();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidRejectedDraft(
  value: unknown,
  accountId: string,
  roomId: string,
  threadRootId?: string,
): value is BotGroupRejectedDraft {
  if (!isRecord(value)) return false;
  if (typeof value.clientId !== 'string' || !value.clientId) return false;
  if (value.accountId !== accountId || value.roomId !== roomId) return false;
  if ((value.threadRootId ?? undefined) !== (threadRootId ?? undefined)) return false;
  if (value.reason !== 'SLOWMODE_LIMITED' && value.reason !== 'TOPIC_LOCKED') return false;
  if (typeof value.text !== 'string') return false;
  if (!Array.isArray(value.attachments)) return false;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  return true;
}

function mergeDraftLists(
  existing: readonly BotGroupRejectedDraft[],
  incoming: readonly BotGroupRejectedDraft[],
): BotGroupRejectedDraft[] {
  const byId = new Map<string, BotGroupRejectedDraft>();
  for (const draft of existing) byId.set(draft.clientId, draft);
  for (const draft of incoming) {
    if (!byId.has(draft.clientId)) byId.set(draft.clientId, draft);
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

function enqueueScopeWrite(scope: string, task: () => Promise<void>): Promise<void> {
  const previous = writeChains.get(scope) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.catch(() => undefined);
  writeChains.set(scope, tracked);
  void tracked.finally(() => {
    if (writeChains.get(scope) === tracked) writeChains.delete(scope);
  });
  return next;
}

async function persistScope(scope: string, drafts: readonly BotGroupRejectedDraft[]): Promise<void> {
  const key = storageKey(scope);
  if (drafts.length === 0) {
    await AsyncStorage.removeItem(key);
  } else {
    await AsyncStorage.setItem(key, JSON.stringify(drafts));
  }
}

export function hydrateBotGroupRejectedDrafts(
  accountId: string,
  roomId: string,
  threadRootId?: string,
): Promise<void> {
  if (!accountId || !roomId) return Promise.resolve();
  const scope = scopeKey(accountId, roomId, threadRootId);
  if (hydratedScopes.has(scope)) return Promise.resolve();
  const existing = pendingHydrations.get(scope);
  if (existing) return existing;
  const load = (async () => {
    let loaded: BotGroupRejectedDraft[] = [];
    const raw = await AsyncStorage.getItem(storageKey(scope));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          loaded = parsed.filter((entry): entry is BotGroupRejectedDraft =>
            isValidRejectedDraft(entry, accountId, roomId, threadRootId),
          );
        }
      } catch {
        loaded = [];
      }
    }
    let reconciled = loaded.filter((entry) => !pendingRemovalKeys.has(draftKey(scope, entry.clientId)));
    let changed = reconciled.length !== loaded.length;
    if (reconciled.some((entry) => entry.pendingOutboxRemoval === true)) {
      const next: BotGroupRejectedDraft[] = [];
      for (const entry of reconciled) {
        if (entry.pendingOutboxRemoval !== true) {
          next.push(entry);
          continue;
        }
        changed = true;
        const outboxKey = durableOutboxRecordKey(entry.accountId, '', entry.roomId, entry.clientId);
        const stillInOutbox = await AsyncStorage.getItem(outboxKey);
        if (stillInOutbox !== null) {
          await import('./durableOutboxFiles')
            .then(({ removeRejectedDraftFiles }) => removeRejectedDraftFiles(entry.accountId, entry.clientId))
            .catch(() => undefined);
          continue;
        }
        const { pendingOutboxRemoval: _ignored, ...published } = entry;
        next.push(published);
      }
      reconciled = next;
    }
    hydratedScopes.add(scope);
    if (changed) {
      const merged = mergeDraftLists(byScope.get(scope) ?? [], reconciled);
      if (merged.length > 0) byScope.set(scope, merged);
      else byScope.delete(scope);
      await persistScope(scope, merged).catch(() => undefined);
      notify();
    } else if (reconciled.length > 0) {
      const current = byScope.get(scope) ?? [];
      const merged = mergeDraftLists(current, reconciled);
      byScope.set(scope, merged);
      notify();
    }
  })().finally(() => {
    if (pendingHydrations.get(scope) === load) pendingHydrations.delete(scope);
  });
  pendingHydrations.set(scope, load);
  return load;
}

export function reconcilePendingBotGroupRejectedDrafts(accountId: string): Promise<void> {
  if (!accountId || reconciledAccounts.has(accountId)) return Promise.resolve();
  const existing = pendingAccountReconciles.get(accountId);
  if (existing) return existing;
  const prefix = `${STORAGE_PREFIX}${encodeURIComponent(accountId)}/`;
  const run = (async () => {
    const keys = await AsyncStorage.getAllKeys();
    const accountKeys = keys.filter((key) => key.startsWith(prefix));
    for (const key of accountKeys) {
      const raw = await AsyncStorage.getItem(key);
      if (!raw || !raw.includes('"pendingOutboxRemoval":true')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const pendingScopes = new Set<string>();
      for (const entry of parsed) {
        if (!isRecord(entry) || entry.pendingOutboxRemoval !== true) continue;
        if (entry.accountId !== accountId || typeof entry.roomId !== 'string' || !entry.roomId) continue;
        const threadRootId = typeof entry.threadRootId === 'string' && entry.threadRootId ? entry.threadRootId : undefined;
        const scope = scopeKey(accountId, entry.roomId, threadRootId);
        if (pendingScopes.has(scope)) continue;
        pendingScopes.add(scope);
        await hydrateBotGroupRejectedDrafts(accountId, entry.roomId, threadRootId);
      }
    }
    reconciledAccounts.add(accountId);
  })().finally(() => {
    if (pendingAccountReconciles.get(accountId) === run) pendingAccountReconciles.delete(accountId);
  });
  pendingAccountReconciles.set(accountId, run);
  return run;
}

export async function saveBotGroupRejectedDraft(
  draft: BotGroupRejectedDraft,
  options?: { deferPublish?: boolean },
): Promise<void> {
  if (!draft.accountId || !draft.roomId || !draft.clientId) return;
  const scope = scopeKey(draft.accountId, draft.roomId, draft.threadRootId);
  const key = draftKey(scope, draft.clientId);
  await enqueueScopeWrite(scope, async () => {
    await hydrateBotGroupRejectedDrafts(draft.accountId, draft.roomId, draft.threadRootId);
    const current = byScope.get(scope) ?? [];
    if (current.some((entry) => entry.clientId === draft.clientId)) return;
    const stored: BotGroupRejectedDraft = options?.deferPublish
      ? { ...draft, pendingOutboxRemoval: true }
      : { ...draft, pendingOutboxRemoval: undefined };
    const next = [...current, stored].sort((a, b) => a.createdAt - b.createdAt);
    await persistScope(scope, next);
    if (options?.deferPublish) unpublishedKeys.add(key);
    byScope.set(scope, next);
    if (!options?.deferPublish) notify();
  });
}

export async function publishBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId: string | undefined,
  clientId: string,
): Promise<void> {
  if (!accountId || !roomId || !clientId) return;
  const scope = scopeKey(accountId, roomId, threadRootId);
  const key = draftKey(scope, clientId);
  const wasUnpublished = unpublishedKeys.delete(key);
  const current = byScope.get(scope);
  if (current) {
    const index = current.findIndex((entry) => entry.clientId === clientId);
    if (index >= 0 && current[index]!.pendingOutboxRemoval) {
      const updated = current.map((entry) => {
        if (entry.clientId !== clientId) return entry;
        const { pendingOutboxRemoval: _ignored, ...published } = entry;
        return published;
      });
      byScope.set(scope, updated);
    }
  }
  if (wasUnpublished) notify();
  await enqueueScopeWrite(scope, async () => {
    try {
      await hydrateBotGroupRejectedDrafts(accountId, roomId, threadRootId);
    } catch {
      return;
    }
    const latest = byScope.get(scope) ?? [];
    let changed = false;
    const next = latest.map((entry) => {
      if (entry.clientId !== clientId || !entry.pendingOutboxRemoval) return entry;
      changed = true;
      const { pendingOutboxRemoval: _ignored, ...published } = entry;
      return published;
    });
    if (changed) {
      byScope.set(scope, next);
      notify();
    }
    await persistScope(scope, next).catch(() => undefined);
  });
}

export function peekBotGroupRejectedDrafts(
  accountId: string,
  roomId: string,
  threadRootId?: string,
): readonly BotGroupRejectedDraft[] {
  if (!accountId || !roomId) return EMPTY_REJECTED_DRAFTS;
  const scope = scopeKey(accountId, roomId, threadRootId);
  const cached = visibleSnapshots.get(scope);
  if (cached) return cached;
  const list = byScope.get(scope);
  if (!list || list.length === 0) return EMPTY_REJECTED_DRAFTS;
  const visible = list.filter((entry) => !entry.pendingOutboxRemoval && !unpublishedKeys.has(draftKey(scope, entry.clientId)));
  const result = visible.length > 0 ? visible : EMPTY_REJECTED_DRAFTS;
  visibleSnapshots.set(scope, result);
  return result;
}

export function peekBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId?: string,
): BotGroupRejectedDraft | null {
  return peekBotGroupRejectedDrafts(accountId, roomId, threadRootId)[0] ?? null;
}

export function hasBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId: string | undefined,
  clientId: string,
): boolean {
  if (!accountId || !roomId || !clientId) return false;
  const scope = scopeKey(accountId, roomId, threadRootId);
  if (pendingRemovalKeys.has(draftKey(scope, clientId))) return false;
  const list = byScope.get(scope);
  return Boolean(list?.some((entry) => entry.clientId === clientId));
}

export async function markBotGroupRejectedDraftNotified(
  accountId: string,
  roomId: string,
  threadRootId: string | undefined,
  clientId: string,
): Promise<void> {
  if (!accountId || !roomId || !clientId) return;
  const scope = scopeKey(accountId, roomId, threadRootId);
  const current = byScope.get(scope);
  if (current) {
    const index = current.findIndex((entry) => entry.clientId === clientId);
    if (index >= 0 && !current[index]!.notified) {
      const updated = current.map((entry) => (entry.clientId === clientId ? { ...entry, notified: true } : entry));
      byScope.set(scope, updated);
      notify();
    }
  }
  await enqueueScopeWrite(scope, async () => {
    try {
      await hydrateBotGroupRejectedDrafts(accountId, roomId, threadRootId);
    } catch {
      return;
    }
    const latest = byScope.get(scope) ?? [];
    const target = latest.find((entry) => entry.clientId === clientId);
    if (!target) return;
    const next = target.notified
      ? latest
      : latest.map((entry) => (entry.clientId === clientId ? { ...entry, notified: true } : entry));
    if (next !== latest) {
      byScope.set(scope, next);
      notify();
    }
    await persistScope(scope, next).catch(() => undefined);
  });
}

export async function updateBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId: string | undefined,
  clientId: string,
  updater: (draft: BotGroupRejectedDraft) => BotGroupRejectedDraft,
): Promise<void> {
  if (!accountId || !roomId || !clientId) return;
  const scope = scopeKey(accountId, roomId, threadRootId);
  const key = draftKey(scope, clientId);
  if (pendingRemovalKeys.has(key)) return;
  const applyUpdate = (list: readonly BotGroupRejectedDraft[]) => {
    let changed = false;
    const next = list.map((entry) => {
      if (entry.clientId !== clientId) return entry;
      const updated = updater(entry);
      if (JSON.stringify(updated) === JSON.stringify(entry)) return entry;
      changed = true;
      return {
        ...updated,
        clientId: entry.clientId,
        accountId: entry.accountId,
        roomId: entry.roomId,
        threadRootId: entry.threadRootId,
        reason: entry.reason,
        createdAt: entry.createdAt,
        notified: entry.notified,
      };
    });
    return { next, changed };
  };
  const current = byScope.get(scope);
  if (current) {
    const { next, changed } = applyUpdate(current);
    if (changed) {
      byScope.set(scope, next);
      notify();
    }
  }
  await enqueueScopeWrite(scope, async () => {
    try {
      await hydrateBotGroupRejectedDrafts(accountId, roomId, threadRootId);
    } catch {
      return;
    }
    if (pendingRemovalKeys.has(key)) return;
    const latest = byScope.get(scope) ?? [];
    const { next, changed } = applyUpdate(latest);
    if (changed) {
      byScope.set(scope, next);
      notify();
    }
    await persistScope(scope, next).catch(() => undefined);
  });
}

export async function consumeBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId: string | undefined,
  clientId: string,
): Promise<void> {
  if (!accountId || !roomId || !clientId) return;
  const scope = scopeKey(accountId, roomId, threadRootId);
  const key = draftKey(scope, clientId);
  pendingRemovalKeys.add(key);
  const wasUnpublished = unpublishedKeys.delete(key);
  const current = byScope.get(scope);
  if (current && current.some((entry) => entry.clientId === clientId)) {
    const remaining = current.filter((entry) => entry.clientId !== clientId);
    if (remaining.length > 0) byScope.set(scope, remaining);
    else byScope.delete(scope);
    if (!wasUnpublished) notify();
  }
  await enqueueScopeWrite(scope, async () => {
    try {
      await hydrateBotGroupRejectedDrafts(accountId, roomId, threadRootId);
    } catch {
      return;
    }
    const latest = byScope.get(scope) ?? [];
    const remaining = latest.filter((entry) => entry.clientId !== clientId && !pendingRemovalKeys.has(draftKey(scope, entry.clientId)));
    if (remaining.length !== latest.length) {
      if (remaining.length > 0) byScope.set(scope, remaining);
      else byScope.delete(scope);
      if (!wasUnpublished) notify();
    }
    let persisted = false;
    try {
      await persistScope(scope, remaining);
      pendingRemovalKeys.delete(key);
      persisted = true;
    } catch {
      try {
        await persistScope(scope, remaining);
        pendingRemovalKeys.delete(key);
        persisted = true;
      } catch { }
    }
    if (persisted) {
      await import('./durableOutboxFiles')
        .then(({ removeRejectedDraftFiles }) => removeRejectedDraftFiles(accountId, clientId))
        .catch(() => undefined);
    }
  });
}

export function useBotGroupRejectedDrafts(
  accountId: string,
  roomId: string,
  threadRootId?: string,
): readonly BotGroupRejectedDraft[] {
  useEffect(() => {
    if (!accountId || !roomId) return;
    void hydrateBotGroupRejectedDrafts(accountId, roomId, threadRootId).catch(() => undefined);
  }, [accountId, roomId, threadRootId]);

  return useSyncExternalStore(
    subscribe,
    () => peekBotGroupRejectedDrafts(accountId, roomId, threadRootId),
    () => EMPTY_REJECTED_DRAFTS,
  );
}

export function useBotGroupRejectedDraft(
  accountId: string,
  roomId: string,
  threadRootId?: string,
): BotGroupRejectedDraft | null {
  return useBotGroupRejectedDrafts(accountId, roomId, threadRootId)[0] ?? null;
}

export function resetBotGroupRejectedDraftsForTest(): void {
  byScope.clear();
  visibleSnapshots.clear();
  unpublishedKeys.clear();
  pendingRemovalKeys.clear();
  hydratedScopes.clear();
  pendingHydrations.clear();
  reconciledAccounts.clear();
  pendingAccountReconciles.clear();
  writeChains.clear();
  notify();
}
