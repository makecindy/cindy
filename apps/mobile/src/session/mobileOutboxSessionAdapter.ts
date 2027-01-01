import { DeviceLinkError } from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { DeviceLinkInvokeOptions } from '@/device-link/DeviceLinkContext';
import type { localNetworkStore } from '@/device-link/localNetworkStatus';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { cindyMakeOutboxPolicy } from './cindyMakeOutboxPolicy';
import { hasUncreatedHostSession, isDurableOutboxHandedOff, isDurableOutboxSettled, isInterruptedCreationDraft, needsPostHostCreation, type DurableOutboxRecord } from './durableOutbox';
import { isNewSessionHostId, sessionFromCreateResult } from './newSession';
import type { remoteSessionStore } from './remoteSessionStore';
import { outboxItemAttachments } from './sessionOutbox';
import type { RemoteSession } from './types';

type SessionSource = Pick<RemoteSession, 'id' | 'source' | 'deviceLinkDeviceId' | 'pendingLocalCreation'>;
type OutboxLease = ReturnType<typeof remoteSessionStore.acquireSessionMessageWork>;

const findOutboxSession = (record: DurableOutboxRecord, sessions: readonly SessionSource[]) =>
  sessions.find((session) => session.id === record.item.sessionId && session.deviceLinkDeviceId === record.deviceId);

export function outboxSessionIsHidden(record: DurableOutboxRecord, sessions: readonly SessionSource[]): boolean {
  return !CINDY_MAKE_ENABLED && isCindyMakeSource(findOutboxSession(record, sessions)?.source);
}

export function outboxSessionKey(record: DurableOutboxRecord): string {
  return JSON.stringify([record.deviceId, record.item.sessionId]);
}

export function canConnectOutboxPeer(link: {
  status: string;
  getConnectionState?(deviceId: string): { status: string; usingRetainedDirect?: boolean };
  getPresenceAvailability(deviceId: string): boolean | null;
}, deviceId: string, options?: {
  localNetwork: ReturnType<typeof localNetworkStore.getSnapshot>;
  isDeviceUnresponsive(deviceId: string): boolean;
  isDeviceRevoked(deviceId: string): boolean;
}): boolean {
  const network = options?.localNetwork;
  if (network?.status === 'unavailable' && network.connectedType === undefined) return false;
  if (options?.isDeviceUnresponsive(deviceId) || options?.isDeviceRevoked(deviceId)) return false;
  const route = link.getConnectionState?.(deviceId);
  if ((route?.status ?? link.status) !== 'online') return false;
  const presence = link.getPresenceAvailability(deviceId);
  if (presence === false) return false;
  return network?.status !== 'unavailable' || presence === true || route?.usingRetainedDirect === true;
}

export function outboxNeedsReconciliation(record: DurableOutboxRecord, isHistoryActive: boolean): boolean {
  return !isDurableOutboxHandedOff(record) || !!record.cancelRequested || isHistoryActive || needsPostHostCreation(record);
}

const OUTBOX_SESSION_HANDOFF_TTL_MS = 15_000;
const MAX_OUTBOX_SESSION_HANDOFFS = 32;

export interface OutboxSessionHandoffKey {
  accountKey: string;
  deviceId: string;
  sessionId: string;
  clientId: string;
  connectionEpoch: number;
}

export interface OutboxSessionHandoffEntry extends OutboxSessionHandoffKey {
  session: RemoteSession;
}

const handedOffOutboxSessions = new Map<string, { at: number; connectionEpoch: number; session: RemoteSession }>();

function outboxSessionHandoffMapKey(
  key: Pick<OutboxSessionHandoffKey, 'accountKey' | 'deviceId' | 'sessionId' | 'clientId'>,
): string {
  return JSON.stringify([key.accountKey, key.deviceId, key.sessionId, key.clientId]);
}

function pruneHandedOffOutboxSessions(now: number): void {
  for (const [key, entry] of handedOffOutboxSessions) {
    if (now - entry.at >= OUTBOX_SESSION_HANDOFF_TTL_MS || handedOffOutboxSessions.size > MAX_OUTBOX_SESSION_HANDOFFS) {
      handedOffOutboxSessions.delete(key);
    }
  }
}

export function seedOutboxSessionHandoff(entry: OutboxSessionHandoffEntry, now = Date.now()): void {
  if (!entry.accountKey || !entry.deviceId || !entry.sessionId || !entry.clientId) return;
  if (entry.session.id !== entry.sessionId) return;
  const mapKey = outboxSessionHandoffMapKey(entry);
  handedOffOutboxSessions.delete(mapKey);
  handedOffOutboxSessions.set(mapKey, { at: now, connectionEpoch: entry.connectionEpoch, session: entry.session });
  pruneHandedOffOutboxSessions(now);
}

export function peekOutboxSessionClearBoundary(
  query: OutboxSessionHandoffKey,
  now = Date.now(),
): null | undefined {
  const mapKey = outboxSessionHandoffMapKey(query);
  const entry = handedOffOutboxSessions.get(mapKey);
  if (!entry) return undefined;
  if (now - entry.at >= OUTBOX_SESSION_HANDOFF_TTL_MS || entry.connectionEpoch !== query.connectionEpoch) {
    handedOffOutboxSessions.delete(mapKey);
    return undefined;
  }
  return entry.session.clearedAt == null ? null : undefined;
}

export function takeOutboxSessionHandoff(
  query: OutboxSessionHandoffKey,
  now = Date.now(),
): RemoteSession | undefined {
  const mapKey = outboxSessionHandoffMapKey(query);
  const entry = handedOffOutboxSessions.get(mapKey);
  if (!entry) return undefined;
  handedOffOutboxSessions.delete(mapKey);
  if (now - entry.at >= OUTBOX_SESSION_HANDOFF_TTL_MS || entry.connectionEpoch !== query.connectionEpoch) {
    return undefined;
  }
  return entry.session.id === query.sessionId ? entry.session : undefined;
}

export function clearOutboxSessionHandoffs(): void {
  handedOffOutboxSessions.clear();
}

export interface OutboxSessionAccessDeps {
  getSessions(): readonly SessionSource[];
  getRecords(): readonly DurableOutboxRecord[];
  isCurrent(): boolean;
  guard(): void;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[] | undefined,
    options: DeviceLinkInvokeOptions & { preSend(): void },
  ): Promise<unknown>;
  readSession(record: DurableOutboxRecord): Promise<RemoteSession>;
  takeSeededSession?(record: DurableOutboxRecord): RemoteSession | undefined;
  isForeground(): boolean;
  canContinueInBackground?(record: DurableOutboxRecord): boolean;
  canConnect(deviceId: string): boolean;
  isCreationHeld(sessionId: string): boolean;
  hasCreationTask(sessionId: string): boolean;
  needsReconciliation(record: DurableOutboxRecord): boolean;
}

function needsCreationAccess(record: DurableOutboxRecord): boolean {
  return !!record.creation && !record.chat && !record.resourceRef && !isDurableOutboxSettled(record);
}

export function createOutboxSessionAccess(deps: OutboxSessionAccessDeps) {
  const knownSession = (record: DurableOutboxRecord) => findOutboxSession(record, deps.getSessions());
  const hidden = (record: DurableOutboxRecord) => outboxSessionIsHidden(record, deps.getSessions());
  const invokeOwned =
    (record: DurableOutboxRecord, options?: DeviceLinkInvokeOptions): RemoteInvoke =>
    async (deviceId, channel, args) => {
      const creating = needsCreationAccess(record);
      const postHost = needsPostHostCreation(record);
      let written = false;
      const revocation = creating ? revokedDevicesStore.getRevocationToken(deviceId) : undefined;
      const guardRecord = () => {
        deps.guard();
        options?.preSend?.();
        if (deviceId !== record.deviceId) throw new Error('OUTBOX_DEVICE_CHANGED');
        if (!deps.getRecords().includes(record)) throw new Error('OUTBOX_STALE_WRITE');
        if (hidden(record)) throw new Error('OUTBOX_SESSION_DISABLED');
      };
      const preSend = () => {
        guardRecord();
        if (!creating) return;
        if (!isNewSessionHostId(deviceId)) throw new Error('OUTBOX_DEVICE_CHANGED');
        const revoked = revokedDevicesStore.has(deviceId);
        if (!revoked && revocation !== revokedDevicesStore.getRevocationToken(deviceId)) {
          throw Object.assign(new DeviceLinkError('NOT_CONNECTED', 'OUTBOX_ACCESS_CHANGED'), { inFlight: written, retryable: true });
        }
        if (revoked || !deps.canConnect(deviceId)) {
          const message = revoked ? 'DEVICE_LINK_ACCESS_REVOKED' : 'DEVICE_OFFLINE';
          if (!postHost) throw Object.assign(new DeviceLinkError('NOT_CONNECTED', message), { inFlight: written, retryable: true });
          throw new DeviceLinkError(revoked ? 'ACCESS_REVOKED' : 'DEVICE_OFFLINE', message);
        }
      };
      try {
        preSend();
        const result = await deps.invoke(deviceId, channel, args, {
          ...options,
          ...(creating && { onRequestWritten: () => {
            written = true;
            options?.onRequestWritten?.();
          } }),
          preSend,
        });
        guardRecord();
        return result as never;
      } catch (error) {
        if (!postHost || !(error instanceof DeviceLinkError)
          || !['ACCESS_REVOKED', 'REMOTE_DISABLED', 'DEVICE_OFFLINE'].includes(error.code)) throw error;
        throw Object.assign(new DeviceLinkError(error.code, error.message), error, {
          cause: error, retryable: true, inFlight: error.inFlight ?? written,
        });
      }
    };
  const sessionReads = new Map<string, { at: number; read: Promise<RemoteSession> }>();
  const readSessionOnce = (record: DurableOutboxRecord): Promise<RemoteSession> => {
    const key = JSON.stringify([record.deviceId, record.item.sessionId, record.item.clientId]);
    const now = Date.now();
    for (const [other, entry] of sessionReads) if (now - entry.at >= 2_000) sessionReads.delete(other);
    const cached = sessionReads.get(key);
    if (cached) return cached.read;
    const seeded = deps.takeSeededSession?.(record);
    if (seeded && seeded.id === record.item.sessionId) {
      try {
        deps.guard();
        if (!deps.getRecords().includes(record)) throw new Error('OUTBOX_STALE_WRITE');
        if (hidden(record)) throw new Error('OUTBOX_SESSION_DISABLED');
      } catch (error) {
        return Promise.reject(error);
      }
      const read = Promise.resolve(seeded);
      sessionReads.set(key, { at: now, read });
      return read;
    }
    const read = deps.readSession(record);
    sessionReads.set(key, { at: now, read });
    read.catch(() => {
      if (sessionReads.get(key)?.read === read) sessionReads.delete(key);
    });
    return read;
  };
  const canRun = (record: DurableOutboxRecord) => {
    if (record.chat || !(deps.isForeground() || deps.canContinueInBackground?.(record) === true)) return false;
    if (needsCreationAccess(record) && !isNewSessionHostId(record.deviceId)) return false;
    const row = knownSession(record);
    return (!CINDY_MAKE_ENABLED && isCindyMakeSource(row?.source)) ||
      isDurableOutboxSettled(record) ||
      (!record.suspended &&
        !record.creation?.cancelled &&
        deps.needsReconciliation(record) &&
        !(row?.source === 'side-chat' && row.pendingLocalCreation) &&
        !deps.isCreationHeld(record.item.sessionId) &&
        deps.canConnect(record.deviceId) &&
        !deps.hasCreationTask(record.item.sessionId));
  };
  const sessionPolicy = (record: DurableOutboxRecord) =>
    cindyMakeOutboxPolicy(record, {
      knownSession: () => knownSession(record),
      readSession: () => readSessionOnce(record),
      isCurrent: () => deps.isCurrent() && deps.getRecords().includes(record),
    });
  return { hidden, invokeOwned, readSessionOnce, canRun, sessionPolicy };
}

export interface OutboxMessageLeaseDeps {
  isCurrent(): boolean;
  getRecords(): readonly DurableOutboxRecord[];
  hidden(record: DurableOutboxRecord): boolean;
  isCreationHeld?(sessionId: string): boolean;
  needsReconciliation(record: DurableOutboxRecord): boolean;
  restoreEditable(record: DurableOutboxRecord): boolean;
  dismissCancelled(record: { sessionId: string; deviceId: string }): void;
  store: Pick<typeof remoteSessionStore, 'getSessions' | 'upsertDeviceSession' | 'applySessionPatch' | 'acquireSessionMessageWork'>;
}

export function createOutboxMessageLeases(deps: OutboxMessageLeaseDeps) {
  const leases = new Map<string, OutboxLease>();
  const refresh = () => {
    if (!deps.isCurrent()) return;
    const keys = new Set<string>();
    for (const record of deps.getRecords()) {
      if (record.chat) continue;
      if (deps.hidden(record)) continue;
      if (isDurableOutboxSettled(record)) {
        if (record.cleanupOutcome === 'cancelled' && record.cancelRequested && record.creation
          && !record.creation.hostCreated && !record.prepared && !record.template) {
          deps.dismissCancelled({ sessionId: record.item.sessionId, deviceId: record.deviceId });
        }
        continue;
      }
      if (deps.isCreationHeld?.(record.item.sessionId)) continue;
      if (deps.restoreEditable(record)) continue;
      if (record.creation?.cancelled) {
        deps.dismissCancelled({
          sessionId: record.item.sessionId,
          deviceId: record.deviceId,
        });
        continue;
      }
      const existing = record.creation && !record.creation.hostCreated
        ? deps.store.getSessions().find(session => session.id === record.item.sessionId)
        : undefined;
      if (existing?.cacheSeeded && !existing.creationPreviewOnly && existing.deviceLinkDeviceId === record.deviceId
        && hasUncreatedHostSession(record)) {
        deps.store.applySessionPatch(record.deviceId, existing.id, { creationPreviewOnly: true });
      } else if (record.creation && !record.creation.hostCreated && !isInterruptedCreationDraft(record) && !existing) {
        const projectDir = record.creation.worktree?.fallbackToBaseDir
          ? undefined
          : (record.creation.originalWorkingDir ?? record.creation.worktree?.workingDir);
        deps.store.upsertDeviceSession(
          record.deviceId,
          record.creation.deviceName,
          {
            ...sessionFromCreateResult({ sessionId: record.item.sessionId }, {
              ...record.creation.draft,
              attachments: outboxItemAttachments(record.item),
            }),
            ...(projectDir ? { projectDir } : {}),
            creationPreviewOnly: hasUncreatedHostSession(record),
          },
        );
      }
      if (!deps.needsReconciliation(record)) continue;
      const key = outboxSessionKey(record);
      keys.add(key);
      if (!leases.has(key)) leases.set(key, deps.store.acquireSessionMessageWork(record.item.sessionId, true));
    }
    for (const [key, lease] of leases)
      if (!keys.has(key)) {
        lease.release();
        leases.delete(key);
      }
  };
  const dispose = () => {
    for (const lease of leases.values()) lease.release();
  };
  return { leases, refresh, dispose };
}
