import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../maker-ipc/channelReplyRequest';

const replyOriginRevision = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface ReplyOriginMutation { targetSessionId: string; request?: ChannelReplyRequest }
const mutation = new AsyncLocalStorage<ReplyOriginMutation>();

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
  constructor(private readonly capture: () => {
    assertCurrent(): void;
    read(id: string): Promise<string | null>;
    write(id: string, value: string): Promise<void>;
  }) {}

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
      const current = raw === null ? null : JSON.parse(raw);
      if (current === null || (current.state === 'active' && current.targetSessionId === targetSessionId)) return async () => {};
    }
    const record = { version: 1, revision: randomUUID(), targetSessionId: targetSessionId ?? null, request: origin?.request ?? null };
    storage.assertCurrent();
    await this.serialize(async () => {
      storage.assertCurrent();
      await storage.write(id, JSON.stringify({ ...record, state: 'pending' }));
    });
    storage.assertCurrent();
    return () => this.serialize(async () => {
      storage.assertCurrent();
      const raw = await storage.read(id);
      const pending = raw === null ? null : JSON.parse(raw);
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

  async read(id: string, targetSessionId: string, isActiveStandaloneRun?: () => boolean): Promise<ChannelReplyRequest | null> {
    const storage = this.capture();
    storage.assertCurrent();
    const raw = await storage.read(id);
    storage.assertCurrent();
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (value?.version !== 1 || value.state !== 'active') throw new ChannelReplyUnavailableError();
    if (value.targetSessionId === null && value.request === null &&
        typeof value.revision === 'string' && replyOriginRevision.test(value.revision) &&
        isActiveStandaloneRun?.()) return null;
    if (value.targetSessionId !== targetSessionId) {
      throw new ChannelReplyUnavailableError();
    }
    if (value.request === null) return null;
    if (value.request?.sessionId !== targetSessionId || typeof value.request?.clientId !== 'string' ||
        !value.request.clientId) throw new ChannelReplyUnavailableError();
    return { sessionId: targetSessionId, clientId: value.request.clientId };
  }
}
