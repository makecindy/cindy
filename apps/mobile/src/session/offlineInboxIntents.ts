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
interface IntentWrite {
  seq: number;
  failed?: true;
  before?: { intent?: OfflineInboxIntent; write?: IntentWrite };
}
const keyWrites = new Map<string, IntentWrite>();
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
    next.set(offlineInboxIntentKey(intent.deviceId, intent.sessionId), intent);
  }
  if (
    next.size === intentsByKey.size &&
    [...next].every(([key, value]) => JSON.stringify(intentsByKey.get(key)) === JSON.stringify(value))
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

function beginIntentWrite(key: string): IntentWrite {
  const write = { seq: ++writeSeq, before: { intent: intentsByKey.get(key), write: keyWrites.get(key) } };
  keyWrites.set(key, write);
  return write;
}

function rollbackIntentWrite(key: string, write: IntentWrite, epoch: number): void {
  write.failed = true;
  if (epoch !== writeEpoch || keyWrites.get(key) !== write) return;
  let before = write.before;
  while (before?.write?.failed) before = before.write.before;
  if (before?.write) keyWrites.set(key, before.write);
  else keyWrites.delete(key);
  const rolledBack = new Map(intentsByKey);
  if (before?.intent) rolledBack.set(key, before.intent);
  else rolledBack.delete(key);
  intentsByKey = rolledBack;
  emit();
}

function canRestoreIntent(intent: OfflineInboxIntent, readSeq: number): boolean {
  const write = keyWrites.get(offlineInboxIntentKey(intent.deviceId, intent.sessionId));
  if (!write || write.seq <= readSeq) return true;
  let before = write.before;
  while (before?.write?.before) before = before.write.before;
  if (before && !before.write && !before.intent) before.intent = intent;
  return false;
}

export async function hydrateMobileOfflineInboxIntents(userId: string): Promise<void> {
  const trimmed = userId.trim();
  if (trimmed !== activeUserId) {
    activeUserId = trimmed;
    keyWrites.clear();
    intentsByKey = new Map();
    emit();
  }
  if (!trimmed) return;
  const epoch = writeEpoch;
  const readSeq = writeSeq;
  const sameOwner = () => epoch === writeEpoch && activeUserId === trimmed;
  await persistQueue;
  if (!sameOwner()) return;
  const raw = await AsyncStorage.getItem(storageKeyForUser(trimmed)).catch(() => null);
  if (!raw || !sameOwner()) return;
  try {
    const parsed = JSON.parse(raw) as { intents?: unknown };
    const restored = normalizeOfflineInboxIntents(parsed?.intents).filter((intent) => {
      return canRestoreIntent(intent, readSeq);
    });
    replaceIntents([...intentsByKey.values(), ...restored]);
  } catch {
  }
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
  const write = beginIntentWrite(key);
  const next = new Map(intentsByKey);
  next.set(key, intent);
  intentsByKey = next;
  emit();
  try {
    if (trimmed) await persistCurrentForUser(trimmed, epoch);
    write.before = undefined;
  } catch (err) {
    rollbackIntentWrite(key, write, epoch);
    throw err;
  }
}

export async function removeMobileOfflineInboxIntent(
  userId: string,
  deviceId: string,
  sessionId: string,
): Promise<void> {
  const epoch = writeEpoch;
  const key = offlineInboxIntentKey(deviceId, sessionId);
  const write = beginIntentWrite(key);
  if (intentsByKey.has(key)) {
    const next = new Map(intentsByKey);
    next.delete(key);
    intentsByKey = next;
    emit();
  }
  const trimmed = userId.trim() || activeUserId;
  try {
    if (trimmed) await persistCurrentForUser(trimmed, epoch);
    write.before = undefined;
  } catch (err) {
    rollbackIntentWrite(key, write, epoch);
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
      keyWrites.set(key, { seq: ++writeSeq });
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
  keyWrites.clear();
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
): Promise<void> {
  const intent = resolveOfflineSnoozeIntent(deviceId, sessionId, rawHostSession, snoozedUntil);
  if (!intent) {
    await removeMobileOfflineInboxIntent(userId, deviceId, sessionId);
    return;
  }
  await upsertMobileOfflineInboxIntent(userId, intent);
}

export async function queueMobileOfflineInboxComplete(
  userId: string,
  deviceId: string,
  sessionId: string,
  rawHostSession: OfflineInboxSessionSnapshot,
  options?: { expectedCompletionToken?: string },
): Promise<void> {
  const intent = createOfflineCompleteIntent(deviceId, sessionId, rawHostSession, undefined, options);
  await upsertMobileOfflineInboxIntent(userId, intent);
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
  const run = (async () => {
    const intents = deps.getIntents(deviceId);
    if (intents.length === 0) return;

    const isIntentCurrent = (intent: OfflineInboxIntent): boolean => {
      if (!deps.isStillCurrent()) return false;
      const current = deps.getCurrentIntent(deviceId, intent.sessionId);
      return Boolean(current && current.createdAt === intent.createdAt && current.kind === intent.kind);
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

      let freshSession: RemoteSession | null =
        intent.kind === 'snooze'
          ? (deps.getCachedFreshSession(deviceId, intent.sessionId) ?? null)
          : null;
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
  })();
  inFlightByDevice.set(deviceId, run);
  void run.finally(() => {
    if (inFlightByDevice.get(deviceId) === run) inFlightByDevice.delete(deviceId);
  });
  return run;
}

export const __testing = {
  reset(): void {
    activeUserId = '';
    writeEpoch += 1;
    writeSeq = 0;
    keyWrites.clear();
    persistQueue = Promise.resolve();
    intentsByKey = new Map();
    inFlightByDevice.clear();
    emit();
  },
};
