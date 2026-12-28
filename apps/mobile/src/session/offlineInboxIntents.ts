import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';
import {
  captureSessionActivityAnchor,
  createOfflineCompleteIntent,
  evaluateOfflineInboxIntentReplay,
  normalizeOfflineInboxIntents,
  offlineInboxIntentKey,
  resolveOfflineSnoozeIntent,
  type OfflineInboxIntent,
  type OfflineInboxReplayRejectReason,
  type OfflineInboxSessionSnapshot,
} from '@cindy/maker-shared/offline-inbox-intent';
import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTaskBusyArchiveBlockedError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import { isExplicitRemoteNotFoundError } from '@/session/newSessionWorktree';
import type { RemoteSession } from '@/session/types';

const STORAGE_KEY_PREFIX = 'cindy.offlineInboxIntents.v1.';

let activeUserId = '';
let writeEpoch = 0;
let writeSeq = 0;
let revision = 0;
let intentsByKey = new Map<string, OfflineInboxIntent>();
const keyWriteSeq = new Map<string, number>();
const removedSentReminders = new Map<string, string[]>();
const sendingReminders = new Set<{ scope: string; until: string }>();
let persistQueue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function storageKeyForUser(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

function emit(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function replaceIntents(nextList: OfflineInboxIntent[]): void {
  const next = new Map<string, OfflineInboxIntent>();
  for (const intent of normalizeOfflineInboxIntents(nextList)) {
    const key = offlineInboxIntentKey(intent.deviceId, intent.sessionId);
    const current = intentsByKey.get(key);
    const unchanged = current && (keyWriteSeq.has(key) || JSON.stringify(current) === JSON.stringify(intent));
    next.set(key, unchanged ? current : intent);
  }
  if (
    next.size === intentsByKey.size &&
    [...next].every(([key, value]) => intentsByKey.get(key) === value)
  ) {
    return;
  }
  intentsByKey = next;
  emit();
}

function enqueuePersist(task: () => Promise<void>): Promise<void> {
  const next = persistQueue.then(task, task);
  persistQueue = next.catch(() => undefined);
  return next;
}

async function persistCurrentForUser(userId: string, epoch: number): Promise<void> {
  if (!userId.trim() || epoch !== writeEpoch) return;
  await enqueuePersist(async () => {
    if (!userId.trim() || epoch !== writeEpoch) return;
    const key = storageKeyForUser(userId);
    const normalized = normalizeOfflineInboxIntents([...intentsByKey.values()]);
    if (normalized.length === 0) {
      await AsyncStorage.removeItem(key);
      return;
    }
    const serialized = JSON.stringify({ schemaVersion: 1, intents: normalized });
    if (epoch !== writeEpoch) return;
    await AsyncStorage.setItem(key, serialized);
    if (epoch !== writeEpoch) {
      await AsyncStorage.removeItem(key).catch(() => undefined);
    }
  });
}

export function subscribeMobileOfflineInboxIntents(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMobileOfflineInboxIntentsRevision(): number {
  return revision;
}

export function useMobileOfflineInboxIntentsRevision(): number {
  return useSyncExternalStore(
    subscribeMobileOfflineInboxIntents,
    getMobileOfflineInboxIntentsRevision,
    getMobileOfflineInboxIntentsRevision,
  );
}

export function getMobileOfflineInboxIntent(
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
): OfflineInboxIntent | undefined {
  if (!deviceId || !sessionId) return undefined;
  return intentsByKey.get(offlineInboxIntentKey(deviceId, sessionId));
}

export function getMobileOfflineInboxIntentsForDevice(deviceId: string): OfflineInboxIntent[] {
  const trimmed = deviceId.trim();
  if (!trimmed) return [];
  const out: OfflineInboxIntent[] = [];
  for (const intent of intentsByKey.values()) {
    if (intent.deviceId === trimmed) out.push(intent);
  }
  return out;
}

export async function hydrateMobileOfflineInboxIntents(userId: string): Promise<void> {
  const trimmed = userId.trim();
  if (trimmed !== activeUserId) {
    activeUserId = trimmed;
    keyWriteSeq.clear();
    removedSentReminders.clear();
    intentsByKey = new Map();
    emit();
  }
  if (!trimmed) return;
  const epoch = writeEpoch;
  const raw = await AsyncStorage.getItem(storageKeyForUser(trimmed)).catch(() => null);
  if (epoch !== writeEpoch || activeUserId !== trimmed) return;
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { intents?: unknown };
    const untouched = normalizeOfflineInboxIntents(parsed?.intents).filter(intent =>
      !keyWriteSeq.has(offlineInboxIntentKey(intent.deviceId, intent.sessionId)),
    );
    replaceIntents([...intentsByKey.values(), ...untouched]);
  } catch {
  }
}

function sentReminders(key: string, userId = activeUserId): string[] {
  const stored = intentsByKey.get(key)?.sentSnoozedUntil ?? removedSentReminders.get(key) ?? [];
  const sending = [...sendingReminders].filter((entry) => entry.scope === `${userId}\n${key}`);
  return [...stored, ...sending.map((entry) => entry.until)];
}

export function captureSentReminders(userId: string, deviceId: string, sessionId: string): string[] {
  return sentReminders(offlineInboxIntentKey(deviceId, sessionId), userId.trim());
}

function withSentReminders(intent: OfflineInboxIntent, sent: string[]): OfflineInboxIntent {
  return sent.length ? { ...intent, sentSnoozedUntil: [...new Set([...sent, ...(intent.sentSnoozedUntil ?? [])])] } : intent;
}

export async function upsertMobileOfflineInboxIntent(
  userId: string,
  intent: OfflineInboxIntent,
): Promise<void> {
  const trimmed = userId.trim();
  if (trimmed && activeUserId !== trimmed) {
    activeUserId = trimmed;
  }
  const epoch = writeEpoch;
  const key = offlineInboxIntentKey(intent.deviceId, intent.sessionId);
  const previous = intentsByKey.get(key);
  const token = (writeSeq += 1);
  keyWriteSeq.set(key, token);
  const next = new Map(intentsByKey);
  next.set(key, withSentReminders(intent, sentReminders(key)));
  removedSentReminders.delete(key);
  intentsByKey = next;
  emit();
  if (!trimmed) return;
  try {
    await persistCurrentForUser(trimmed, epoch);
  } catch (err) {
    if (epoch === writeEpoch && keyWriteSeq.get(key) === token) {
      const rolledBack = new Map(intentsByKey);
      if (previous) rolledBack.set(key, previous);
      else rolledBack.delete(key);
      intentsByKey = rolledBack;
      emit();
    }
    throw err;
  }
}

const pendingOnlineWrites = new WeakMap<OfflineInboxIntent, number>();

export function beginOnlineInboxWrite(userId: string, deviceId: string, sessionId: string, until?: string | null) {
  const sending = until ? { scope: `${userId.trim()}\n${offlineInboxIntentKey(deviceId, sessionId)}`, until } : undefined;
  if (sending) sendingReminders.add(sending);
  const intent = activeUserId === userId ? getMobileOfflineInboxIntent(deviceId, sessionId) : undefined;
  if (!intent && !sending) return;
  if (intent) pendingOnlineWrites.set(intent, (pendingOnlineWrites.get(intent) ?? 0) + 1);
  return async (confirmed: boolean) => {
    if (sending) sendingReminders.delete(sending);
    if (!intent) return;
    const remaining = (pendingOnlineWrites.get(intent) ?? 1) - 1;
    if (remaining) pendingOnlineWrites.set(intent, remaining);
    else pendingOnlineWrites.delete(intent);
    if (confirmed && activeUserId === userId && getMobileOfflineInboxIntent(deviceId, sessionId) === intent) {
      await removeMobileOfflineInboxIntent(userId, deviceId, sessionId, { confirmed: true });
    }
  };
}

export async function removeMobileOfflineInboxIntent(
  userId: string,
  deviceId: string,
  sessionId: string,
  options?: { confirmed?: boolean; keepSent?: boolean },
): Promise<void> {
  const epoch = writeEpoch;
  const key = offlineInboxIntentKey(deviceId, sessionId);
  const previous = intentsByKey.get(key);
  const token = (writeSeq += 1);
  keyWriteSeq.set(key, token);
  if (options?.keepSent && previous?.sentSnoozedUntil) removedSentReminders.set(key, previous.sentSnoozedUntil);
  if (intentsByKey.has(key)) {
    const next = new Map(intentsByKey);
    next.delete(key);
    intentsByKey = next;
    emit();
  }
  const trimmed = userId.trim() || activeUserId;
  if (!trimmed) return;
  try {
    await persistCurrentForUser(trimmed, epoch);
  } catch (err) {
    if (!options?.confirmed && epoch === writeEpoch && keyWriteSeq.get(key) === token) {
      const rolledBack = new Map(intentsByKey);
      if (previous) rolledBack.set(key, previous);
      else rolledBack.delete(key);
      intentsByKey = rolledBack;
      emit();
    }
    throw err;
  }
}

export async function clearMobileOfflineInboxIntentsForDevice(
  userId: string,
  deviceId: string,
): Promise<void> {
  const trimmedDevice = deviceId.trim();
  if (!trimmedDevice) return;
  const epoch = writeEpoch;
  let changed = false;
  const next = new Map<string, OfflineInboxIntent>();
  for (const [key, intent] of intentsByKey) {
    if (intent.deviceId === trimmedDevice) {
      keyWriteSeq.set(key, ++writeSeq);
      changed = true;
    } else next.set(key, intent);
  }
  if (changed) {
    intentsByKey = next;
    emit();
  }
  const trimmedUser = userId.trim() || activeUserId;
  if (trimmedUser) {
    await persistCurrentForUser(trimmedUser, epoch).catch(() => undefined);
  }
}

export async function clearAllMobileOfflineInboxIntents(): Promise<void> {
  writeEpoch += 1;
  activeUserId = '';
  keyWriteSeq.clear();
  removedSentReminders.clear();
  sendingReminders.clear();
  if (intentsByKey.size > 0) {
    intentsByKey = new Map();
    emit();
  }
  const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
  const targets = keys.filter((key) => key.startsWith(STORAGE_KEY_PREFIX));
  if (targets.length > 0) {
    await AsyncStorage.multiRemove(targets).catch(() => undefined);
  }
}

export async function queueMobileOfflineInboxSnooze(
  userId: string,
  deviceId: string,
  sessionId: string,
  rawHostSession: OfflineInboxSessionSnapshot,
  snoozedUntil: string | null,
  alreadySent = false,
  captured?: readonly string[],
): Promise<void> {
  const sent = captured ?? sentReminders(offlineInboxIntentKey(deviceId, sessionId));
  const unconfirmed = sent[sent.length - 1];
  const ownSent = [...(captured ?? []), ...(alreadySent && snoozedUntil !== null ? [snoozedUntil] : [])];
  const intent = resolveOfflineSnoozeIntent(
    deviceId,
    sessionId,
    snoozedUntil === null && unconfirmed ? { ...rawHostSession, snoozedUntil: unconfirmed, snoozedAt: null } : rawHostSession,
    snoozedUntil,
  );
  if (!intent) {
    await removeMobileOfflineInboxIntent(userId, deviceId, sessionId);
    return;
  }
  await upsertMobileOfflineInboxIntent(userId, {
    ...intent,
    basedOnSnoozedAt: rawHostSession.snoozedAt ?? null,
    ...(ownSent.length ? { sentSnoozedUntil: [...new Set(ownSent)] } : {}),
  });
}

export async function queueMobileOfflineInboxComplete(
  userId: string,
  deviceId: string,
  sessionId: string,
  rawHostSession: OfflineInboxSessionSnapshot,
  options?: { expectedCompletionToken?: string },
  captured?: readonly string[],
): Promise<void> {
  const intent = createOfflineCompleteIntent(deviceId, sessionId, rawHostSession, undefined, options);
  await upsertMobileOfflineInboxIntent(userId, {
    ...intent,
    basedOnSnoozedAt: rawHostSession.snoozedAt ?? null,
    ...(captured?.length ? { sentSnoozedUntil: [...captured] } : {}),
  });
}

export type MobileAutomationCheckResult = 'active' | 'none' | 'transient' | 'unknown';
export type MobileSharedTaskCheckResult = 'active' | 'inactive' | 'transient' | 'unknown';
export type MobileWorktreePreflightResult = 'clean' | 'dirty' | 'transient' | 'unknown';

export interface MobileOfflineInboxReplayDeps {
  userId: string;
  deviceId: string;
  getIntents(deviceId: string): OfflineInboxIntent[];
  getCurrentIntent(deviceId: string, sessionId: string): OfflineInboxIntent | undefined;
  removeIntent(userId: string, deviceId: string, sessionId: string): Promise<void>;
  isStillCurrent(): boolean;
  getCachedFreshSession(deviceId: string, sessionId: string): RemoteSession | undefined;
  fetchFreshSession(deviceId: string, sessionId: string): Promise<RemoteSession | null>;
  isRunning(sessionId: string): boolean;
  checkActiveBoundAutomation(
    deviceId: string,
    session: RemoteSession,
  ): Promise<MobileAutomationCheckResult>;
  checkActiveOwnedSharedTask(
    deviceId: string,
    sessionId: string,
  ): Promise<MobileSharedTaskCheckResult>;
  preflightWorktree(
    deviceId: string,
    sessionId: string,
  ): Promise<MobileWorktreePreflightResult>;
  patchMeta(deviceId: string, sessionId: string, patch: Record<string, unknown>): Promise<RemoteSession>;
  applyPatchedSession(deviceId: string, sessionId: string, patch: Partial<RemoteSession>): void;
  markAutomationTaskRead(
    deviceId: string,
    session: RemoteSession,
    expectedCompletionToken?: string,
  ): Promise<void>;
  requestReseed?(deviceId: string): void;
  notifyRejected(intent: OfflineInboxIntent, reason: OfflineInboxReplayRejectReason): void;
  notifySnoozeFailed(intent: OfflineInboxIntent): void;
  nowMs?: () => number;
}

const inFlightByDevice = new Map<string, Promise<void>>();

export function isInboxActivityConflict(error: unknown): boolean {
  return formatRemoteError(error).includes('[PRECONDITION_FAILED] Inbox activity changed before completion');
}

export function isOfflineInboxTransientError(err: unknown): boolean {
  if (isTransientRemoteError(err) || isDeviceUnresponsiveRemoteError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /TIMEOUT|NOT_CONNECTED|DEVICE_OFFLINE|LINK_NOT_OPEN|DbClient not ready/i.test(message);
}

function isTransientReplayError(err: unknown): boolean {
  return isOfflineInboxTransientError(err);
}

const lastSaveWarnings = new Map<string, number>();

export function warnOfflineInboxSaveFailed(phase: 'persist-sent-reminder' | 'clear-superseded-intent'): void {
  const now = Date.now();
  if (now - (lastSaveWarnings.get(phase) ?? -Infinity) < 60_000) return;
  lastSaveWarnings.set(phase, now);
  console.warn('[offline-inbox] replay', { phase, code: 'STORAGE_WRITE_FAILED' });
}

function isOwnSentReminder(intent: OfflineInboxIntent, session: RemoteSession): boolean {
  return intent.sentSnoozedUntil?.includes(session.snoozedUntil ?? '') ?? false;
}

function remindedSinceQueued(intent: OfflineInboxIntent, session: RemoteSession | null | undefined): boolean {
  if (!session?.snoozedAt || intent.basedOnSnoozedAt === undefined) return false;
  const current = Date.parse(session.snoozedAt);
  return Number.isFinite(current) && (intent.basedOnSnoozedAt === null || current > Date.parse(intent.basedOnSnoozedAt));
}

function hasLaterReminder(intent: OfflineInboxIntent, session: RemoteSession | null | undefined): boolean {
  return !!session && !isOwnSentReminder(intent, session) && remindedSinceQueued(intent, session);
}

export function replayMobileOfflineInboxIntentsForDevice(
  deps: MobileOfflineInboxReplayDeps,
): Promise<void> {
  const { deviceId, userId } = deps;
  const existing = inFlightByDevice.get(deviceId);
  if (existing) return existing;
  const safeRemoveIntent = async (sessionId: string): Promise<void> => {
    try {
      await deps.removeIntent(userId, deviceId, sessionId);
    } catch {
    }
  };
  const run = Promise.resolve().then(async () => {
    const intents = deps.getIntents(deviceId);
    if (intents.length === 0) return;

    const isIntentCurrent = (intent: OfflineInboxIntent): boolean => {
      if (!deps.isStillCurrent()) return false;
      const current = deps.getCurrentIntent(deviceId, intent.sessionId);
      return current === intent && !pendingOnlineWrites.has(intent);
    };

    let needsReseed = false;
    const reject = async (
      intent: OfflineInboxIntent,
      reason: OfflineInboxReplayRejectReason | 'snooze-failed',
    ): Promise<boolean> => {
      if (!isIntentCurrent(intent)) return false;
      await safeRemoveIntent(intent.sessionId);
      if (!deps.isStillCurrent() || deps.getCurrentIntent(deviceId, intent.sessionId)) return false;
      if (reason === 'snooze-failed') deps.notifySnoozeFailed(intent);
      else deps.notifyRejected(intent, reason);
      return true;
    };

    for (const intent of intents) {
      if (!isIntentCurrent(intent)) continue;

      const cachedSession =
        intent.kind === 'snooze'
          ? (deps.getCachedFreshSession(deviceId, intent.sessionId) ?? null)
          : null;
      const beforeRead = cachedSession && isOwnSentReminder(intent, cachedSession) && remindedSinceQueued(intent, cachedSession)
        ? cachedSession : null;
      let freshSession = beforeRead ? null : cachedSession;
      if (!freshSession) {
        try {
          freshSession = await deps.fetchFreshSession(deviceId, intent.sessionId);
        } catch (err) {
          if (isExplicitRemoteNotFoundError(err)) {
            freshSession = null;
          } else if (isTransientReplayError(err)) {
            continue;
          } else {
            if (!isIntentCurrent(intent)) continue;
            if (intent.kind === 'complete') {
              await reject(intent, 'preflight-unknown');
            }
            continue;
          }
        }
      }
      if (!isIntentCurrent(intent)) continue;

      if (beforeRead) {
        const current = deps.getCachedFreshSession(deviceId, intent.sessionId);
        if (!current) continue;
        const cancelled = beforeRead.snoozedUntil != null && current.snoozedUntil == null;
        const changed = current.status !== beforeRead.status || current.userSendAt !== beforeRead.userSendAt;
        const superseded = changed && evaluateOfflineInboxIntentReplay(intent, current, { nowMs: deps.nowMs?.() }).action === 'drop';
        if (cancelled || superseded) {
          await safeRemoveIntent(intent.sessionId);
          continue;
        }
      }

      if (hasLaterReminder(intent, freshSession)) {
        await safeRemoveIntent(intent.sessionId);
        continue;
      }

      const decision = evaluateOfflineInboxIntentReplay(intent, freshSession, {
        isRunning: deps.isRunning(intent.sessionId),
        nowMs: deps.nowMs?.(),
      });

      if (decision.action === 'drop') {
        await safeRemoveIntent(intent.sessionId);
        continue;
      }

      if (decision.action === 'reject') {
        const removed = await reject(intent, decision.reason);
        if (removed && decision.reason === 'new-activity' && freshSession && !needsReseed) {
          const cached = deps.getCachedFreshSession(deviceId, intent.sessionId);
          const current = cached && captureSessionActivityAnchor(cached);
          const fresh = captureSessionActivityAnchor(freshSession);
          needsReseed = !current || fresh.basedOnActivityAt !== current.basedOnActivityAt
            || fresh.basedOnUserSendAt !== current.basedOnUserSendAt;
        }
        continue;
      }

      if (decision.action === 'apply-snooze') {
        if (hasLaterReminder(intent, deps.getCachedFreshSession(deviceId, intent.sessionId))) {
          await safeRemoveIntent(intent.sessionId);
          continue;
        }
        if (decision.snoozedUntil !== null) {
          intent.sentSnoozedUntil = [...new Set([...(intent.sentSnoozedUntil ?? []), decision.snoozedUntil])];
          void persistCurrentForUser(userId, writeEpoch).catch(() => warnOfflineInboxSaveFailed('persist-sent-reminder'));
        }
        try {
          const updated = await deps.patchMeta(deviceId, intent.sessionId, {
            snoozedUntil: decision.snoozedUntil,
          });
          if (!isIntentCurrent(intent)) continue;
          if ((updated?.snoozedUntil ?? null) !== decision.snoozedUntil) {
            await reject(intent, 'snooze-failed');
            continue;
          }
          deps.applyPatchedSession(deviceId, intent.sessionId, {
            snoozedUntil: updated.snoozedUntil ?? null,
            snoozedAt: updated.snoozedAt ?? null,
          });
          await safeRemoveIntent(intent.sessionId);
        } catch (err) {
          if (isTransientReplayError(err)) continue;
          if (!isIntentCurrent(intent)) continue;
          if (isExplicitRemoteNotFoundError(err)) await safeRemoveIntent(intent.sessionId);
          else await reject(intent, 'snooze-failed');
        }
        continue;
      }

      if (!freshSession) continue;
      const automationStatus =
        freshSession.imInboxBound || freshSession.pinnedAt != null
          ? 'active'
          : await deps.checkActiveBoundAutomation(deviceId, freshSession);
      if (!isIntentCurrent(intent)) continue;
      if (automationStatus === 'transient') continue;
      if (automationStatus === 'unknown') {
        await reject(intent, 'preflight-unknown');
        continue;
      }
      if (automationStatus === 'active') {
        try {
          if (freshSession.inboxHandledAt !== undefined) {
            const updated = await deps.patchMeta(deviceId, intent.sessionId, {
              inboxHandled: freshSession.lastActivityAt ?? freshSession.userSendAt ?? null,
            });
            if (!isIntentCurrent(intent)) continue;
            if (typeof updated?.inboxHandledAt !== 'string') throw new Error('UNSUPPORTED_CAPABILITY');
            deps.applyPatchedSession(deviceId, intent.sessionId, { inboxHandledAt: updated.inboxHandledAt });
          }
          await (intent.expectedCompletionToken
            ? deps.markAutomationTaskRead(deviceId, freshSession, intent.expectedCompletionToken)
            : deps.markAutomationTaskRead(deviceId, freshSession));
          if (isIntentCurrent(intent)) {
            await safeRemoveIntent(intent.sessionId);
          }
        } catch (err) {
          if (!isIntentCurrent(intent) || isTransientReplayError(err)) continue;
          if (isInboxActivityConflict(err)) {
            if (await reject(intent, 'new-activity')) needsReseed = true;
          } else {
            await reject(intent, 'complete-failed');
          }
        }
        continue;
      }

      const sharedTaskStatus = await deps.checkActiveOwnedSharedTask(deviceId, intent.sessionId);
      if (!isIntentCurrent(intent)) continue;
      if (sharedTaskStatus === 'transient') continue;
      if (sharedTaskStatus === 'active') {
        await reject(intent, 'attached');
        continue;
      }
      if (sharedTaskStatus === 'unknown') {
        await reject(intent, 'preflight-unknown');
        continue;
      }

      const preflight = await deps.preflightWorktree(deviceId, intent.sessionId);
      if (!isIntentCurrent(intent)) continue;
      if (preflight === 'transient') continue;
      if (preflight === 'dirty') {
        await reject(intent, 'dirty-worktree');
        continue;
      }
      if (preflight !== 'clean') {
        await reject(intent, 'preflight-unknown');
        continue;
      }

      if (hasLaterReminder(intent, deps.getCachedFreshSession(deviceId, intent.sessionId))) {
        await safeRemoveIntent(intent.sessionId);
        continue;
      }
      try {
        const updated = await deps.patchMeta(deviceId, intent.sessionId, { status: 'archived' });
        if (!isIntentCurrent(intent)) continue;
        deps.applyPatchedSession(deviceId, intent.sessionId, {
          status: updated.status ?? 'archived',
          pinnedAt: updated.pinnedAt ?? null,
          snoozedUntil: null,
          snoozedAt: null,
          archivedAt: updated.archivedAt ?? null,
        });
        await safeRemoveIntent(intent.sessionId);
      } catch (err) {
        if (isTransientReplayError(err)) continue;
        if (!isIntentCurrent(intent)) continue;
        if (isExplicitRemoteNotFoundError(err)) await safeRemoveIntent(intent.sessionId);
        else await reject(intent, isTaskBusyArchiveBlockedError(err) ? 'running' : 'preflight-unknown');
      }
    }
    if (needsReseed && deps.isStillCurrent()) deps.requestReseed?.(deviceId);
  }).finally(() => {
    if (inFlightByDevice.get(deviceId) === run) inFlightByDevice.delete(deviceId);
  });
  inFlightByDevice.set(deviceId, run);
  return run;
}

export const __testing = {
  reset(): void {
    activeUserId = '';
    writeEpoch += 1;
    writeSeq = 0;
    lastSaveWarnings.clear();
    keyWriteSeq.clear();
    removedSentReminders.clear();
    sendingReminders.clear();
    persistQueue = Promise.resolve();
    intentsByKey = new Map();
    inFlightByDevice.clear();
    emit();
  },
};
