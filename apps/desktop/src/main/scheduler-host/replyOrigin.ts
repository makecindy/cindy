import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../maker-ipc/channelReplyRequest';

/** Host-only provenance. It names an input; it grants neither API nor file access. */
interface ReplyOriginMutation { targetSessionId: string; request?: ChannelReplyRequest }
const mutation = new AsyncLocalStorage<ReplyOriginMutation>();

export function withScheduleReplyOrigin<T>(origin: ReplyOriginMutation, work: () => Promise<T>): Promise<T> {
  return mutation.run(origin, work);
}

export interface ScheduleReplyOriginPersistence {
  prepare(id: string, targetSessionId: string | undefined, targetExplicit?: boolean): Promise<() => Promise<void>>;
}

/** Storage ports are owner-pinned by the host; tests use isolated in-memory state. */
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
      // Non-tool edits preserve unchanged targets, but cannot carry A's input to B.
      if (raw === null || JSON.parse(raw).targetSessionId === targetSessionId) return async () => {};
    }
    const record = { version: 1, revision: randomUUID(), targetSessionId: targetSessionId ?? null, request: origin?.request ?? null };
    storage.assertCurrent();
    // A failed/interrupted schedule mutation cannot silently retain the previous topic.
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
        // The older SQL mutation may already have committed. Neither destination
        // is now proven to match the schedule content; require an explicit rebind.
        storage.assertCurrent();
        await storage.write(id, JSON.stringify({ ...record, state: 'pending' }));
        throw new ChannelReplyUnavailableError();
      }
      storage.assertCurrent();
      await storage.write(id, JSON.stringify({ ...record, state: 'active' }));
      storage.assertCurrent();
    });
  }

  async read(id: string, targetSessionId: string): Promise<ChannelReplyRequest | null> {
    const storage = this.capture();
    storage.assertCurrent();
    const raw = await storage.read(id);
    storage.assertCurrent();
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (value?.version !== 1 || value.state !== 'active' || value.targetSessionId !== targetSessionId) {
      throw new ChannelReplyUnavailableError();
    }
    // Ordinary desktop schedules need no channel reference. The host decides
    // whether absence is permissible using the target's channel associations.
    if (value.request === null) return null;
    if (value.request?.sessionId !== targetSessionId || typeof value.request?.clientId !== 'string' ||
        !value.request.clientId) throw new ChannelReplyUnavailableError();
    return { sessionId: targetSessionId, clientId: value.request.clientId };
  }
}
