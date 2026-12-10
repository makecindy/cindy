import { createHash } from 'node:crypto';
import { decodeDingTalkLaneUserId, decodeFeishuLaneUserId, decodeWecomLane, type IMMessageEvent, type TextChannelIM } from '@cindy/im';
import { captureImAccountGeneration, isImAccountGenerationCurrent, runInImAccountGeneration } from '../accountBoundary.js';
import { ownerScopedImSecretRevision } from '../ownerScopedStorage.js';
import { getTaskInboxIngress, type InboxIngressRecord, type TaskInboxIngress } from '../../localDb/taskInboxIngress.js';
import { TaskEventInbox, type TaskEvent } from '../../maker-ipc/task-event-inbox.js';
import { createLogger } from '../../logger.js';
import { readBotImConnection, secretKeyPrefixFor } from './botImConnectionStore.js';
import { prepareStoredImInputReceipt } from './inputReceipt.js';
import { isStopCommand } from './controlCommands.js';
import type { ImInputReceipt } from './types.js';

const log = createLogger('im:durable-inbox');
const secretKeys = {
  telegram: ['telegram-bot-token', 'telegram-owner-user-id'],
  feishu: ['feishu_bot_app_id', 'feishu_bot_app_secret', 'feishu_bot_owner_open_id'],
  discord: ['discord-bot-token', 'discord-owner-user-id'],
  dingtalk: ['dingtalk-bot-app-key', 'dingtalk-bot-app-secret', 'dingtalk-bot-owner-user-id'],
  wecom: ['wecom-bot-id', 'wecom-bot-secret', 'wecom-owner-user-id'],
} as const;

type SupportedChannel = keyof typeof secretKeys;
interface Binding { contextId: string; ownerId: string; authority: string }
type StoredEvent = Omit<IMMessageEvent, 'raw' | 'delivery' | 'assertCurrent'>;
type StoredInput = { version: 1; event: StoredEvent; sessionId?: string; clientId?: string };
export type PrepareDurableImReceipt = (sessionId: string) => Promise<ImInputReceipt>;

function ownerInput(event: IMMessageEvent, channel: string, binding: Binding): boolean {
  if (event.channelName !== channel || event.contextId !== binding.contextId || event.ambient ||
      event.protectedContent || event.delivery || event.threadTs || event.groupContextLane ||
      isStopCommand(event.text) || event.text.startsWith('/') ||
      (!event.invoked && !event.replyContext && !event.text.trim() && !event.attachments.length && !event.unsupported.length)) return false;
  if (event.replyThread || event.scopeKey) {
    const thread = event.replyThread;
    if (channel !== 'feishu' || event.speaker || !thread || typeof thread.rootMessageId !== 'string' ||
        typeof thread.threadId !== 'string' || !thread.rootMessageId || !thread.threadId ||
        event.scopeKey !== ['feishu-topic', thread.rootMessageId, thread.threadId, event.chatId].join(':')) return false;
  }
  if (!event.speaker) return event.senderId === binding.ownerId && !event.invoked;
  if (!event.invoked || !event.speaker.isOwner || event.speaker.id !== binding.ownerId) return false;
  if (channel === 'feishu') return decodeFeishuLaneUserId(event.senderId)?.chatId === event.chatId;
  if (channel === 'dingtalk') return decodeDingTalkLaneUserId(event.senderId)?.conversationId === event.chatId;
  if (channel === 'wecom') {
    try { const lane = decodeWecomLane(event.senderId); return lane.kind === 'group' && lane.targetId === event.chatId; }
    catch { return false; }
  }
  return channel === 'discord' || channel === 'telegram';
}

function inputLane(event: Pick<IMMessageEvent, 'senderId' | 'scopeKey'>): string {
  return JSON.stringify([event.senderId, event.scopeKey ?? '']);
}

function inboxMessageId(event: Pick<IMMessageEvent, 'contextId' | 'messageId' | 'inboxIdentity'>): string {
  return JSON.stringify([event.contextId, event.inboxIdentity ?? event.messageId]);
}

function encode(event: IMMessageEvent): string {
  const { channelName, senderId, chatId, contextId, messageId, text, interactionSource, speaker,
    invoked, attachments, unsupported, replyContext, feishuReplyAttachments, telegramHistoryTrigger, inboxIdentity, scopeKey, replyThread } = event;
  return JSON.stringify({ version: 1, event: { channelName, senderId, chatId, contextId, messageId, text,
    interactionSource, speaker, invoked, attachments, unsupported, replyContext, feishuReplyAttachments, telegramHistoryTrigger, inboxIdentity, scopeKey, replyThread },
  } satisfies StoredInput);
}

function decode(row: InboxIngressRecord): StoredInput | undefined {
  try {
    const value = JSON.parse(row.payload) as Partial<StoredInput>;
    const event = value.event;
    if (value.version !== 1 || !event || inboxMessageId(event) !== row.messageId ||
        ![event.channelName, event.senderId, event.chatId, event.contextId, event.messageId, event.text].every(x => typeof x === 'string')) return;
    const { channelName, senderId, chatId, contextId, messageId, text, interactionSource, speaker, invoked,
      replyContext, feishuReplyAttachments, telegramHistoryTrigger, inboxIdentity, scopeKey, replyThread } = event;
    const attachments = event.attachments ?? [], unsupported = event.unsupported ?? [];
    if (!Array.isArray(attachments) || !attachments.every(a => a && ['image', 'file'].includes(a.kind) &&
        [a.absPath, a.originalName, a.mimeType].every(x => typeof x === 'string')) ||
        !Array.isArray(unsupported) || !unsupported.every(a => a && typeof a.type === 'string' && typeof a.label === 'string')) return;
    return { version: 1, event: { channelName, senderId, chatId, contextId, messageId, text, interactionSource,
      speaker, invoked, attachments, unsupported, replyContext, feishuReplyAttachments, telegramHistoryTrigger, inboxIdentity, scopeKey, replyThread },
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
      clientId: typeof value.clientId === 'string' ? value.clientId : undefined };
  } catch { return; }
}

/** A connection's persisted credential and owner revisions survive restart, unlike transport generations. */
export function durableImBinding(im: TextChannelIM, channel: string, instanceKey: string): (() => Binding | undefined) | undefined {
  if (!Object.hasOwn(secretKeys, channel) || !im.installInboundAdmission) return;
  const keys = secretKeys[channel as SupportedChannel];
  const transport = im as TextChannelIM & { getOwnerUserId?(): string; getOwnerOpenId?(): string | null; readonly botContextId?: string };
  const connectionId = instanceKey.startsWith(`${channel}#`) ? instanceKey.slice(channel.length + 1) : null;
  if (!connectionId && instanceKey !== channel) return;
  return () => {
    const status = im.getStatus();
    const ownerId = transport.getOwnerUserId?.() ?? transport.getOwnerOpenId?.();
    if (status.kind !== 'connected' || !ownerId) return;
    const contextId = channel === 'discord' ? transport.botContextId : status.appId;
    if (!contextId) return;
    const record = connectionId ? readBotImConnection(connectionId) : null;
    if (connectionId && (!record || record.channel !== channel)) return;
    const prefix = connectionId ? secretKeyPrefixFor(connectionId) : '';
    const revisions = keys.map(key => ownerScopedImSecretRevision(prefix + key));
    if (revisions.includes('missing')) return;
    const authority = createHash('sha256').update(JSON.stringify([channel, instanceKey, record?.createdAt,
      record?.botId, contextId, ownerId, revisions])).digest('hex');
    return { contextId, ownerId, authority };
  };
}

/** The DB owns pending bodies; TaskEventInbox holds at most a lightweight availability notification. */
export function createDurableImInbox(options: {
  source: string; channel: string; binding(): Binding | undefined;
  process(event: IMMessageEvent, prepare: PrepareDurableImReceipt): Promise<void>;
  isInteractionReply(event: IMMessageEvent): boolean;
  groupAuthority?(event: IMMessageEvent): string | undefined;
  onRetained?(event: IMMessageEvent): void;
  inbox?: () => TaskInboxIngress;
}) {
  const readInbox = options.inbox ?? getTaskInboxIngress;
  let closed = false, requested = false;
  let running: Promise<void> | undefined;
  const wake = new TaskEventInbox<TaskEvent>({
    policy: { eligible: () => !closed, deliver: async () => { await drain().catch(retryDrain); return { ok: true }; } },
    settleMs: 10_000, availabilitySettleMs: 0, maxAttempts: 1, log,
  });

  function current(binding: Binding, generation: number): void {
    if (closed || !isImAccountGenerationCurrent(generation) || options.binding()?.authority !== binding.authority) throw new Error('IM input authority changed');
  }

  function authority(event: IMMessageEvent, binding: Binding): string | undefined {
    if (!ownerInput(event, options.channel, binding)) return;
    if (!event.speaker || !['discord', 'telegram'].includes(options.channel)) return binding.authority;
    const stamp = options.groupAuthority?.(event);
    return stamp ? createHash('sha256').update(JSON.stringify([binding.authority, stamp, event.senderId])).digest('hex') : undefined;
  }

  async function processRow(inbox: TaskInboxIngress, row: InboxIngressRecord, input: StoredInput, binding: Binding, generation: number): Promise<string | undefined> {
    const check = () => {
      current(binding, generation);
      if (authority(input.event, binding) !== row.authority) throw new Error('IM lane authorization changed');
    };
    if (row.phase === 'claimed') {
      if (input.sessionId && input.clientId) await inbox.settleIfDelivered(row, { sessionId: input.sessionId, clientId: input.clientId }, check);
      return;
    }
    let sessionId = input.sessionId, awaiting = false, accepted = false;
    const event: IMMessageEvent = { ...input.event, attachments: input.event.attachments.map(a => ({ ...a })), assertCurrent: check,
      delivery: {
        awaitPersistence() { check(); awaiting = true; },
        defer() { check(); awaiting = true; },
        accept() { check(); accepted = true; },
      },
    };
    await options.process(event, async target => {
      sessionId = target;
      const latest = await inbox.read(row.source, row.messageId);
      if (!latest) throw new Error('IM inbox input missing');
      return prepareStoredImInputReceipt(inbox, latest, target, check);
    });
    check();
    const latest = await inbox.read(row.source, row.messageId);
    if (!latest || latest.phase !== 'pending') return;
    if (accepted || !awaiting) { await inbox.settleRecord(latest, check); return; }
    // Only pending inputs are retried; a claimed provider outcome is never replayed.
    return sessionId ?? options.source;
  }

  async function drain(): Promise<void> {
    requested = true;
    if (closed || running) return running;
    const generation = captureImAccountGeneration();
    if (generation === null) { requested = false; return; }
    const operation = runInImAccountGeneration(generation, async () => {
      while (requested && !closed) {
        requested = false;
        const binding = options.binding();
        if (!binding) return;
        const inbox = readInbox();
        const blockedLanes = new Set<string>();
        for (const row of await inbox.pending(options.source, true)) {
          current(binding, generation);
          const input = decode(row);
          if (!input || authority(input.event, binding) !== row.authority) {
            await inbox.settleRecord(row, () => current(binding, generation));
            continue;
          }
          const lane = inputLane(input.event);
          if (blockedLanes.has(lane)) continue;
          const blocked = await processRow(inbox, row, input, binding, generation);
          if (blocked) {
            blockedLanes.add(lane);
            wake.defer({ sessionId: blocked, clientId: options.source + ':' + lane, isCurrent: () => !closed && isImAccountGenerationCurrent(generation) });
          }
        }
      }
    });
    running = operation;
    try { await operation; }
    finally {
      if (running === operation) running = undefined;
      if (requested && !closed) requestDrain();
    }
  }
  function retryDrain(): void {
    log.warn('durable IM inbox drain deferred');
    const generation = captureImAccountGeneration();
    if (closed || generation === null) return;
    // A retry carries no message body. Re-read the persisted inbox and authority.
    wake.defer({ sessionId: options.source, clientId: options.source, isCurrent: () => !closed && isImAccountGenerationCurrent(generation) });
  }
  function requestDrain(): void { void drain().catch(retryDrain); }

  return {
    async admit(event: IMMessageEvent): Promise<boolean> {
      const generation = captureImAccountGeneration();
      if (generation === null || closed) return false;
      const binding = options.binding();
      if (!binding || options.isInteractionReply(event)) return false;
      const stamp = authority(event, binding);
      if (!stamp) return false;
      return runInImAccountGeneration(generation, async () => {
        event.assertCurrent?.(); current(binding, generation);
        const inbox = readInbox();
        const messageId = inboxMessageId(event);
        const existing = await inbox.read(options.source, messageId);
        if (existing && existing.authority !== stamp) {
          // Known old authorization is never replayed or reassigned to a new grant.
          current(binding, generation);
          if (existing.phase === 'pending') await inbox.settleRecord(existing, () => current(binding, generation));
          return true;
        }
        await inbox.retain(options.source, messageId, stamp, encode(event), () => {
          current(binding, generation);
          if (authority(event, binding) === stamp) options.onRetained?.(event);
        });
        current(binding, generation);
        if (authority(event, binding) !== stamp) throw new Error('IM lane authorization changed');
        requestDrain();
        return true;
      });
    },
    restore() { wake.clear(); return drain().catch(retryDrain); },
    async cancelPending(event: IMMessageEvent): Promise<number> {
      const generation = captureImAccountGeneration(), binding = options.binding();
      if (generation === null || !binding || closed || event.contextId !== binding.contextId || (!event.speaker ? event.senderId !== binding.ownerId : !event.speaker.isOwner || event.speaker.id !== binding.ownerId)) return 0;
      const inbox = readInbox(); let count = 0;
      for (const row of await inbox.pending(options.source)) {
        const input = decode(row);
        if (input && inputLane(input.event) === inputLane(event) && authority(input.event, binding) === row.authority &&
            await inbox.settleRecord(row, () => current(binding, generation))) count++;
      }
      requestDrain();
      return count;
    },
    close() { closed = true; wake.clear(); },
  };
}
