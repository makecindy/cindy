import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../maker-ipc/channelReplyRequest.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const replyOriginRevision = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface ReplyOriginMutation { targetSessionId: string; request?: ChannelReplyRequest }
const mutation = new AsyncLocalStorage<ReplyOriginMutation>();

export interface ScheduleReplyOriginStorage {
  assertCurrent(): void;
  read(id: string): Promise<string | null>;
  write(id: string, value: string): Promise<void>;
}

export interface PreparedScheduleReplyOriginRotation {
  previousSessionId: string;
  nextSessionId: string;
  entries: Array<{ id: string; revision: string }>;
  storage?: ScheduleReplyOriginStorage;
  assertCurrent?: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isValidRequestForSession(request: unknown, sessionId: string): request is ChannelReplyRequest {
  return (
    isRecord(request) &&
    request.sessionId === sessionId &&
    typeof request.clientId === 'string' &&
    request.clientId.length > 0
  );
}

function isActiveRecordForSession(
  record: Record<string, unknown> | null,
  sessionId: string,
): record is {
  version: 1;
  state: 'active';
  revision: string;
  targetSessionId: string;
  request: ChannelReplyRequest | null;
  pendingRotation?: unknown;
} {
  return (
    record !== null &&
    record.version === 1 &&
    record.state === 'active' &&
    typeof record.revision === 'string' &&
    record.targetSessionId === sessionId &&
    (record.request === null || isValidRequestForSession(record.request, sessionId))
  );
}

function isMatchingPendingRotation(
  pendingRotation: unknown,
  revision: string,
  targetSessionId: string,
): boolean {
  return (
    isRecord(pendingRotation) &&
    replyOriginRevision.test(revision) &&
    pendingRotation.revision === revision &&
    pendingRotation.targetSessionId === targetSessionId
  );
}

function resolveRotatableRequestForSession(
  record: Record<string, unknown> | null,
  sessionId: string,
  predecessorSessionIds?: ReadonlySet<string>,
): { matched: true; request: ChannelReplyRequest | null } | { matched: false } {
  if (isActiveRecordForSession(record, sessionId)) {
    return {
      matched: true,
      request:
        record.request === null
          ? null
          : { sessionId, clientId: record.request.clientId },
    };
  }
  if (
    record !== null &&
    record.version === 1 &&
    record.state === 'active' &&
    typeof record.revision === 'string' &&
    typeof record.targetSessionId === 'string' &&
    record.targetSessionId.length > 0 &&
    (isMatchingPendingRotation(record.pendingRotation, record.revision, sessionId) ||
      predecessorSessionIds?.has(record.targetSessionId) === true) &&
    (record.request === null || isValidRequestForSession(record.request, record.targetSessionId))
  ) {
    return {
      matched: true,
      request:
        record.request === null
          ? null
          : { sessionId, clientId: (record.request as ChannelReplyRequest).clientId },
    };
  }
  return { matched: false };
}

export function withScheduleReplyOrigin<T>(origin: ReplyOriginMutation, work: () => Promise<T>,
  activeTopicInput?: { clientId?: string }): Promise<T> {
  if (activeTopicInput && (!activeTopicInput.clientId || origin.request?.sessionId !== origin.targetSessionId ||
      origin.request.clientId !== activeTopicInput.clientId)) throw new ChannelReplyUnavailableError();
  return mutation.run(origin, work);
}

export function withoutScheduleReplyOrigin<T>(work: () => T): T {
  return mutation.exit(work);
}

export interface ScheduleReplyOriginPersistence {
  prepare(id: string, targetSessionId: string | undefined, targetExplicit?: boolean): Promise<() => Promise<void>>;
}

export class ScheduleReplyOrigins implements ScheduleReplyOriginPersistence {
  private tail: Promise<unknown> = Promise.resolve();
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.tail.then(work);
    this.tail = operation.catch(() => undefined);
    return operation;
  }
  constructor(private readonly capture: () => ScheduleReplyOriginStorage) {}

  async prepare(id: string, targetSessionId: string | undefined, targetExplicit = targetSessionId !== undefined): Promise<() => Promise<void>> {
    const origin = mutation.getStore();
    if (!origin && !targetExplicit) return async () => {};
    if (origin && (!targetSessionId || origin.targetSessionId !== targetSessionId ||
        (origin.request && origin.request.sessionId !== targetSessionId))) throw new ChannelReplyUnavailableError();
    const storage = this.capture();
    if (!origin) {
      const raw = await this.serialize(async () => {
        storage.assertCurrent();
        const value = await storage.read(id);
        storage.assertCurrent();
        return value;
      });
      if (raw === null) return async () => {};
      const current = parseRecord(raw);
      if (current === null) throw new ChannelReplyUnavailableError();
      if (
        current?.version === 1 &&
        current.state === 'active' &&
        current.targetSessionId === targetSessionId
      ) {
        return async () => {};
      }
      if (typeof targetSessionId === 'string') {
        const resolved = resolveRotatableRequestForSession(current, targetSessionId);
        if (resolved.matched && typeof current?.revision === 'string') {
          const expectedRevision = current.revision;
          return () => this.serialize(async () => {
            storage.assertCurrent();
            const latestRaw = await storage.read(id);
            storage.assertCurrent();
            if (latestRaw === null) return;
            const latest = parseRecord(latestRaw);
            if (latest?.revision !== expectedRevision) return;
            const latestResolved = resolveRotatableRequestForSession(latest, targetSessionId);
            if (!latestResolved.matched) return;
            const finalized = {
              version: 1,
              state: 'active',
              revision: randomUUID(),
              targetSessionId,
              request: latestResolved.request,
            };
            storage.assertCurrent();
            await storage.write(id, JSON.stringify(finalized));
            storage.assertCurrent();
          });
        }
      }
    }
    const record = {
      version: 1,
      revision: randomUUID(),
      targetSessionId: targetSessionId ?? null,
      request: origin?.request ?? null,
    };
    storage.assertCurrent();
    await this.serialize(async () => {
      storage.assertCurrent();
      await storage.write(id, JSON.stringify({ ...record, state: 'pending' }));
    });
    storage.assertCurrent();
    return () => this.serialize(async () => {
      storage.assertCurrent();
      const raw = await storage.read(id);
      const pending = raw === null ? null : parseRecord(raw);
      if (pending?.state !== 'pending' || pending.revision !== record.revision) {
        storage.assertCurrent();
        await storage.write(id, JSON.stringify({ ...record, state: 'pending' }));
        throw new ChannelReplyUnavailableError();
      }
      storage.assertCurrent();
      await storage.write(id, JSON.stringify({ ...record, state: 'active' }));
      storage.assertCurrent();
    });
  }

  async prepareRotation(
    scheduleIds: readonly string[],
    previousSessionId: string,
    nextSessionId: string,
    assertCurrent?: () => void,
    predecessorSessionIds?: ReadonlySet<string>,
  ): Promise<PreparedScheduleReplyOriginRotation> {
    assertCurrent?.();
    const uniqueIds = [...new Set(scheduleIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (uniqueIds.length === 0) {
      return { previousSessionId, nextSessionId, entries: [], assertCurrent };
    }
    const storage = this.capture();
    const checkCurrent = () => {
      assertCurrent?.();
      storage.assertCurrent();
    };
    return this.serialize(async () => {
      const staged: Array<{ id: string; revision: string }> = [];
      const undoStaged = async () => {
        for (const entry of staged) {
          try {
            checkCurrent();
            const raw = await storage.read(entry.id);
            checkCurrent();
            if (raw === null) continue;
            const current = parseRecord(raw);
            if (
              !isActiveRecordForSession(current, previousSessionId) ||
              current.revision !== entry.revision ||
              !isMatchingPendingRotation(current.pendingRotation, entry.revision, nextSessionId)
            ) {
              continue;
            }
            const restored = {
              version: 1,
              state: 'active',
              revision: randomUUID(),
              targetSessionId: previousSessionId,
              request:
                current.request === null
                  ? null
                  : { sessionId: previousSessionId, clientId: current.request.clientId },
            };
            checkCurrent();
            await storage.write(entry.id, JSON.stringify(restored));
          } catch {
          }
        }
      };
      try {
        for (const id of uniqueIds) {
          checkCurrent();
          const raw = await storage.read(id);
          checkCurrent();
          if (raw === null) continue;
          const current = parseRecord(raw);
          const resolved = resolveRotatableRequestForSession(
            current,
            previousSessionId,
            predecessorSessionIds,
          );
          if (!resolved.matched) {
            throwIpcError('PRECONDITION_FAILED', 'Schedule reply origin is not ready for canonical rotation');
          }
          const stageRevision = randomUUID();
          const stagedRecord = {
            version: 1,
            state: 'active',
            revision: stageRevision,
            targetSessionId: previousSessionId,
            request: resolved.request,
            pendingRotation: {
              targetSessionId: nextSessionId,
              revision: stageRevision,
            },
          };
          checkCurrent();
          await storage.write(id, JSON.stringify(stagedRecord));
          checkCurrent();
          staged.push({ id, revision: stageRevision });
        }
        return { previousSessionId, nextSessionId, entries: staged, storage, assertCurrent };
      } catch (error) {
        await undoStaged();
        throw error;
      }
    });
  }

  async commitRotation(
    prepared: PreparedScheduleReplyOriginRotation,
    retargetedScheduleIds: readonly string[],
    previousSessionId: string,
    nextSessionId: string,
    assertCurrent?: () => void,
  ): Promise<void> {
    const checkOwner = () => {
      prepared.assertCurrent?.();
      assertCurrent?.();
    };
    const retargeted = new Set(retargetedScheduleIds.filter((id) => typeof id === 'string' && id.length > 0));
    if (prepared.entries.length === 0 && retargeted.size === 0) return;
    await this.serialize(async () => {
      checkOwner();
      const storage = prepared.storage ?? this.capture();
      const checkCurrent = () => {
        checkOwner();
        storage.assertCurrent();
      };
      const handled = new Set<string>();
      for (const entry of prepared.entries) {
        handled.add(entry.id);
        checkCurrent();
        const raw = await storage.read(entry.id);
        checkCurrent();
        if (raw === null) continue;
        const current = parseRecord(raw);
        const matchesStaged =
          isActiveRecordForSession(current, previousSessionId) &&
          current.revision === entry.revision &&
          isMatchingPendingRotation(current.pendingRotation, entry.revision, nextSessionId);
        if (retargeted.has(entry.id)) {
          const resolved = resolveRotatableRequestForSession(current, previousSessionId);
          if (!matchesStaged && !resolved.matched) continue;
          const request = matchesStaged
            ? current.request === null
              ? null
              : { sessionId: nextSessionId, clientId: current.request.clientId }
            : resolved.matched && resolved.request !== null
              ? { sessionId: nextSessionId, clientId: resolved.request.clientId }
              : null;
          const finalized = {
            version: 1,
            state: 'active',
            revision: randomUUID(),
            targetSessionId: nextSessionId,
            request,
          };
          checkCurrent();
          await storage.write(entry.id, JSON.stringify(finalized));
          checkCurrent();
          continue;
        }
        if (!matchesStaged) continue;
        const restored = {
          version: 1,
          state: 'active',
          revision: randomUUID(),
          targetSessionId: previousSessionId,
          request:
            current.request === null
              ? null
              : { sessionId: previousSessionId, clientId: current.request.clientId },
        };
        checkCurrent();
        await storage.write(entry.id, JSON.stringify(restored));
        checkCurrent();
      }
      for (const id of retargeted) {
        if (handled.has(id)) continue;
        checkCurrent();
        const raw = await storage.read(id);
        checkCurrent();
        if (raw === null) continue;
        const current = parseRecord(raw);
        const resolved = resolveRotatableRequestForSession(current, previousSessionId);
        if (!resolved.matched) continue;
        const finalized = {
          version: 1,
          state: 'active',
          revision: randomUUID(),
          targetSessionId: nextSessionId,
          request:
            resolved.request === null
              ? null
              : { sessionId: nextSessionId, clientId: resolved.request.clientId },
        };
        checkCurrent();
        await storage.write(id, JSON.stringify(finalized));
        checkCurrent();
      }
    });
  }

  async rollbackRotation(
    prepared: PreparedScheduleReplyOriginRotation,
    assertCurrent?: () => void,
  ): Promise<void> {
    if (prepared.entries.length === 0) return;
    const checkOwner = () => {
      prepared.assertCurrent?.();
      assertCurrent?.();
    };
    await this.serialize(async () => {
      checkOwner();
      const storage = prepared.storage ?? this.capture();
      const checkCurrent = () => {
        checkOwner();
        storage.assertCurrent();
      };
      for (const entry of prepared.entries) {
        checkCurrent();
        const raw = await storage.read(entry.id);
        checkCurrent();
        if (raw === null) continue;
        const current = parseRecord(raw);
        if (
          !isActiveRecordForSession(current, prepared.previousSessionId) ||
          current.revision !== entry.revision ||
          !isMatchingPendingRotation(current.pendingRotation, entry.revision, prepared.nextSessionId)
        ) {
          continue;
        }
        const restored = {
          version: 1,
          state: 'active',
          revision: randomUUID(),
          targetSessionId: prepared.previousSessionId,
          request:
            current.request === null
              ? null
              : { sessionId: prepared.previousSessionId, clientId: current.request.clientId },
        };
        checkCurrent();
        await storage.write(entry.id, JSON.stringify(restored));
        checkCurrent();
      }
    });
  }

  async read(id: string, targetSessionId: string, isActiveStandaloneRun?: () => boolean): Promise<ChannelReplyRequest | null> {
    const storage = this.capture();
    storage.assertCurrent();
    const raw = await storage.read(id);
    storage.assertCurrent();
    if (raw === null) return null;
    const value = parseRecord(raw);
    if (value?.version !== 1 || value.state !== 'active') throw new ChannelReplyUnavailableError();
    if (value.targetSessionId === null && value.request === null &&
        typeof value.revision === 'string' && replyOriginRevision.test(value.revision) &&
        isActiveStandaloneRun?.()) return null;
    const matchesDirect = value.targetSessionId === targetSessionId;
    const matchesPendingRotation =
      !matchesDirect &&
      typeof value.targetSessionId === 'string' &&
      value.targetSessionId.length > 0 &&
      typeof value.revision === 'string' &&
      isMatchingPendingRotation(value.pendingRotation, value.revision, targetSessionId);
    if (!matchesDirect && !matchesPendingRotation) {
      throw new ChannelReplyUnavailableError();
    }
    if (value.request === null) return null;
    const expectedRequestSessionId = matchesDirect ? targetSessionId : (value.targetSessionId as string);
    if (!isValidRequestForSession(value.request, expectedRequestSessionId)) {
      throw new ChannelReplyUnavailableError();
    }
    return { sessionId: targetSessionId, clientId: value.request.clientId };
  }
}
