import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { groupPluginCaption, readBotGroupPluginCard, BOT_GROUP_EDIT_TEXT_MAX_CHARS, buildEditedBotGroupContent, type ChatServerApi } from '@cindy/maker-shared/botGroupChat';
import type { ChatHistory } from '@cindy/maker-shared/chat-history';
import type { Execution } from './chatExecutionCore.js';
import { chatId as id, chatOperationId, displayText, type ChatRequest, type Message } from './chatServerGroupCore.js';
import { ChatResponseError, chatRetryDeadline, missingGroupCode, retryableResponse } from './chatServerErrors.js';

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function validRevision(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function createChatMessageEdits(ports: {
  current(): boolean;
  self(): string;
  resolveRoomId(groupId: string): string | Promise<string>;
  validateRoom(room: string): Promise<unknown>;
  api: ChatRequest;
  changed(room: string): void;
  checkRoomLeases(room: string): void;
  hasSourcePlanning(room: string, sourceId: string): boolean;
  retirePlanning(room: string, sourceId: string): void;
  ensureRegistered?(): Promise<void>;
  history?(): ChatHistory | undefined;
  needsHistoryRefresh?(room: string): boolean;
  invalidateMessage?(room: string, messageId: string, threadRootId: string | null | undefined, deleted: boolean): void;
}) {
  const { api, current, changed, resolveRoomId, validateRoom, retirePlanning } = ports;
  let stopVersion = 0;
  const roomStopVersions = new Map<string, number>();
  const messageStopVersions = new Map<string, number>();
  const activeReruns = new Map<string, { room: string; messageId: string; revision: number; controller: AbortController }>();
  const messageKey = (room: string, messageId: string) => `${room}:${messageId}`;

  const abortMessageReruns = (room: string, messageId: string, newerRevision?: number) => {
    const key = messageKey(room, messageId);
    const active = activeReruns.get(key);
    if (!active) return;
    if (newerRevision !== undefined && active.revision >= newerRevision) return;
    activeReruns.delete(key);
    active.controller.abort();
  };

  const cancelRoom = (room: string) => {
    roomStopVersions.set(room, ++stopVersion);
    for (const [key, active] of activeReruns) {
      if (active.room !== room) continue;
      activeReruns.delete(key);
      active.controller.abort();
    }
  };

  const cancelMessage = (room: string, messageId: string) => {
    messageStopVersions.set(messageKey(room, messageId), ++stopVersion);
    abortMessageReruns(room, messageId);
  };

  async function beforeStop(roomId: unknown, scopeInput?: unknown, guard?: () => void) {
    if (scopeInput === 'all') return;
    const parsed = id.safeParse(roomId);
    if (!parsed.success) return;
    try {
      const room = await resolveRoomId(parsed.data);
      await validateRoom(room);
      guard?.();
      cancelRoom(room);
    } catch {
      return;
    }
  }

  async function editMessage(input: unknown): ReturnType<NonNullable<ChatServerApi['editMessage']>> {
    try {
      const i = z.object({
        groupId: id,
        messageId: id,
        text: z.string().max(BOT_GROUP_EDIT_TEXT_MAX_CHARS),
        expectedRevision: z.number().int().positive(),
        clientId: chatOperationId,
        rerunIfActive: z.boolean().optional(),
      }).strict().parse(input);
      const stopVersionAtStart = stopVersion;
      const resolved = resolveRoomId(i.groupId);
      const room = typeof resolved === 'string' ? resolved : await resolved;
      const msgKey = messageKey(room, i.messageId);
      const isStopped = () => (roomStopVersions.get(room) ?? 0) > stopVersionAtStart
        || (messageStopVersions.get(msgKey) ?? 0) > stopVersionAtStart;

      await validateRoom(room);
      if (!ports.self()) await ports.ensureRegistered?.();

      const mergeEditCache = async (
        seq: string,
        content: Message['content'],
        revision: number,
        deleted = false,
      ) => {
        const cached = ports.history?.()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
        if (!deleted && cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision >= revision))) {
          return;
        }
        const patch: Pick<Message, 'id' | 'seq' | 'content' | 'revision'> & { deleted?: boolean } = {
          id: i.messageId,
          seq,
          content,
          revision,
          ...(deleted ? { deleted: true } : {}),
        };
        await ports.history?.()?.mergeMessage(room, patch).catch(() => undefined);
      };

      const source = await api<Message>(`/conversations/${room}/messages/${i.messageId}`);
      const currentRevision = validRevision(source.revision) ?? 1;
      if (source.deleted) {
        abortMessageReruns(room, i.messageId);
        await mergeEditCache(source.seq, source.content, currentRevision, true);
        ports.invalidateMessage?.(room, i.messageId, source.threadRootId, true);
        changed(room);
        return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
      }
      if (source.origin === 'system') return { ok: false, errorCode: 'SYSTEM_MESSAGE_READ_ONLY' };
      if (source.authorId !== ports.self()) return { ok: false, errorCode: 'AUTHOR_REQUIRED' };

      const built = buildEditedBotGroupContent(source.content, i.text);
      if (currentRevision !== i.expectedRevision) {
        await mergeEditCache(source.seq, source.content, currentRevision, false);
        ports.invalidateMessage?.(room, i.messageId, source.threadRootId, false);
        changed(room);
        if (currentRevision > i.expectedRevision && built.ok && built.unchanged) {
          return { ok: true, revision: currentRevision, unchanged: true };
        }
        return {
          ok: false,
          errorCode: 'REVISION_CONFLICT',
          latestRevision: currentRevision,
          latestText: groupPluginCaption(displayText(source), readBotGroupPluginCard(source)),
        };
      }
      if (!built.ok) return { ok: false, errorCode: built.errorCode };
      if (built.unchanged) return { ok: true, revision: currentRevision, unchanged: true };

      let shouldRerun = false;
      if (i.rerunIfActive !== false && !isStopped()) {
        const executions = await api<Execution[]>(`/conversations/${room}/executions`);
        shouldRerun = !isStopped() && (
          ports.hasSourcePlanning(room, i.messageId)
          || executions.some(e => e.source_message_id === i.messageId && !e.plan_id && (e.status === 'queued' || e.status === 'running'))
        );
      }
      if (!current()) throw new Error('OWNER_CHANGED');

      let patched: { id: string; revision: number };
      try {
        patched = z.object({ id, revision: z.number().int().positive() }).parse(
          await api(`/conversations/${room}/messages/${i.messageId}`, 'PATCH', {
            operationId: i.clientId,
            expectedRevision: i.expectedRevision,
            content: built.content,
          }),
        );
      } catch (error) {
        if (error instanceof ChatResponseError && error.message === 'REVISION_CONFLICT') {
          const fresh = await api<Message>(`/conversations/${room}/messages/${i.messageId}`).catch(() => undefined);
          if (fresh) {
            const freshRevision = validRevision(fresh.revision) ?? 1;
            if (fresh.deleted) abortMessageReruns(room, i.messageId);
            await mergeEditCache(fresh.seq, fresh.content, freshRevision, fresh.deleted);
            ports.invalidateMessage?.(room, i.messageId, fresh.threadRootId, fresh.deleted);
            changed(room);
            if (fresh.deleted) return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
            return {
              ok: false,
              errorCode: 'REVISION_CONFLICT',
              latestRevision: freshRevision,
              latestText: groupPluginCaption(displayText(fresh), readBotGroupPluginCard(fresh)),
            };
          }
          ports.history?.()?.invalidate(room);
          changed(room);
          return { ok: false, errorCode: 'REVISION_CONFLICT' };
        }
        if (error instanceof ChatResponseError && error.message === 'MESSAGE_DELETED') {
          abortMessageReruns(room, i.messageId);
          ports.invalidateMessage?.(room, i.messageId, source.threadRootId, true);
          ports.history?.()?.invalidate(room);
          changed(room);
          return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
        }
        throw error;
      }

      retirePlanning(room, i.messageId);
      abortMessageReruns(room, i.messageId, patched.revision);
      await mergeEditCache(source.seq, built.content, patched.revision, false);
      if (ports.needsHistoryRefresh?.(room)) ports.history?.()?.invalidate(room);
      ports.invalidateMessage?.(room, i.messageId, source.threadRootId, false);
      ports.checkRoomLeases(room);
      changed(room);

      if (!shouldRerun) return { ok: true, revision: patched.revision };
      if (isStopped()) return { ok: true, revision: patched.revision, rerun: 'skipped' };

      const controller = new AbortController();
      activeReruns.get(msgKey)?.controller.abort();
      activeReruns.set(msgKey, { room, messageId: i.messageId, revision: patched.revision, controller });

      const continueOpId = randomUUID();
      const deadline = Date.now() + 12_000;
      const delays = [150, 250, 400, 500];
      let attempt = 0;
      let rerun: 'restarted' | 'stop_timeout' | 'blocked_by_plan' | 'failed' | 'skipped' = 'stop_timeout';

      try {
        while (current()) {
          const cached = ports.history?.()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
          if (
            controller.signal.aborted
            || isStopped()
            || (cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision > patched.revision)))
          ) {
            rerun = 'skipped';
            break;
          }
          try {
            await api(`/conversations/${room}/messages/${i.messageId}/continue`, 'POST', { operationId: continueOpId });
            rerun = 'restarted';
            changed(room);
            break;
          } catch (continueError) {
            if (continueError instanceof ChatResponseError && continueError.message === 'PLAN_OPEN') {
              rerun = 'blocked_by_plan';
              break;
            }
            const waitingStop = continueError instanceof ChatResponseError && continueError.message === 'DISCUSSION_ACTIVE';
            const transient = !(continueError instanceof ChatResponseError) || retryableResponse(continueError);
            if (!waitingStop && !transient) {
              rerun = 'failed';
              break;
            }
            const now = Date.now();
            const remaining = deadline - now;
            const serverRetryAt = chatRetryDeadline(continueError);
            if (remaining <= 0 || serverRetryAt > deadline) {
              rerun = 'stop_timeout';
              break;
            }
            if (waitingStop) ports.checkRoomLeases(room);
            const serverWaitMs = serverRetryAt > now ? serverRetryAt - now : 0;
            const waitMs = Math.max(Math.min(delays[Math.min(attempt, delays.length - 1)]!, remaining), serverWaitMs);
            attempt += 1;
            await waitWithAbort(waitMs, controller.signal);
          }
        }
      } finally {
        if (activeReruns.get(msgKey)?.controller === controller) activeReruns.delete(msgKey);
      }

      if (!current() && rerun !== 'restarted') rerun = 'skipped';
      return { ok: true, revision: patched.revision, rerun };
    } catch (error) {
      return {
        ok: false,
        errorCode: error instanceof z.ZodError
          ? 'INVALID_INPUT'
          : error instanceof Error ? missingGroupCode(error.message) : 'REQUEST_FAILED',
      };
    }
  }

  return {
    editMessage,
    beforeStop,
    cancelMessage,
    observeMessageChange(room: string, messageId: string, deleted: boolean, data?: unknown) {
      retirePlanning(room, messageId);
      if (deleted) return abortMessageReruns(room, messageId);
      const update = data as { revision?: unknown; message?: { revision?: unknown } } | undefined;
      const revision = validRevision(update?.revision ?? update?.message?.revision);
      if (revision !== undefined) abortMessageReruns(room, messageId, revision);
    },
    dispose() {
      for (const active of activeReruns.values()) active.controller.abort();
      activeReruns.clear();
      roomStopVersions.clear();
      messageStopVersions.clear();
    },
  };
}
