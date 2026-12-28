import { createHash } from 'node:crypto';
import { decodeDingTalkLaneUserId, decodeFeishuLaneUserId, decodeTelegramMessageId, decodeWecomLane, type IMMessageEvent, type TextChannelIM } from '@cindy/im';
import { captureImAccountGeneration, isImAccountGenerationCurrent, runInImAccountGeneration } from '../accountBoundary.js';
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
type StoredInput = { version: 1; event: StoredEvent; sessionId?: string; clientId?: string; gatePending?: boolean; queuedNotified?: boolean; queuedReactionId?: string };
export type PrepareDurableImReceipt = (sessionId: string) => Promise<ImInputReceipt>;

function ordinaryInput(event: IMMessageEvent, channel: string, binding: Binding): boolean {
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
  if (!event.invoked || event.speaker.isOwner !== (event.speaker.id === binding.ownerId)) return false;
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

function encode(event: IMMessageEvent, gatePending = false, sessionId?: string): string {
  const { channelName, senderId, chatId, contextId, messageId, text, interactionSource, speaker,
    invoked, attachments, unsupported, replyContext, feishuReplyAttachments, feishuTopicRootId, feishuTopicParentId, telegramHistoryTrigger, discordReplyReference, inboxIdentity, scopeKey, replyThread } = event;
  return JSON.stringify({ version: 1, ...(gatePending ? { gatePending } : {}), ...(sessionId ? { sessionId } : {}), event: { channelName, senderId, chatId, contextId, messageId, text,
    interactionSource, speaker, invoked, attachments, unsupported, replyContext, feishuReplyAttachments, ...(feishuTopicRootId ? { feishuTopicRootId } : {}), ...(feishuTopicParentId ? { feishuTopicParentId } : {}), telegramHistoryTrigger, discordReplyReference, inboxIdentity, scopeKey, replyThread },
  } satisfies StoredInput);
}

function decode(row: InboxIngressRecord): StoredInput | undefined {
  try {
    const value = JSON.parse(row.payload) as Partial<StoredInput>;
    const event = value.event;
    if (value.version !== 1 || !event || inboxMessageId(event) !== row.messageId ||
        ![event.channelName, event.senderId, event.chatId, event.contextId, event.messageId, event.text].every(x => typeof x === 'string')) return;
    const { channelName, senderId, chatId, contextId, messageId, text, interactionSource, speaker, invoked,
      replyContext, feishuReplyAttachments, feishuTopicRootId, feishuTopicParentId, telegramHistoryTrigger, discordReplyReference, inboxIdentity, scopeKey, replyThread } = event;
    if (feishuTopicRootId !== undefined && typeof feishuTopicRootId !== 'string') return;
    if (feishuTopicParentId !== undefined && typeof feishuTopicParentId !== 'string') return;
    if (discordReplyReference && (typeof discordReplyReference.messageId !== 'string' ||
        (discordReplyReference.channelId !== undefined && typeof discordReplyReference.channelId !== 'string'))) return;
    const attachments = event.attachments ?? [], unsupported = event.unsupported ?? [];
    if (!Array.isArray(attachments) || !attachments.every(a => a && ['image', 'file'].includes(a.kind) &&
        [a.absPath, a.originalName, a.mimeType].every(x => typeof x === 'string')) ||
        !Array.isArray(unsupported) || !unsupported.every(a => a && typeof a.type === 'string' && typeof a.label === 'string')) return;
    return { version: 1, event: { channelName, senderId, chatId, contextId, messageId, text, interactionSource,
      speaker, invoked, attachments, unsupported, replyContext, feishuReplyAttachments, ...(feishuTopicRootId ? { feishuTopicRootId } : {}), ...(feishuTopicParentId ? { feishuTopicParentId } : {}), telegramHistoryTrigger, discordReplyReference, inboxIdentity, scopeKey, replyThread },
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
      clientId: typeof value.clientId === 'string' ? value.clientId : undefined, gatePending: value.gatePending === true, queuedNotified: value.queuedNotified === true,
      queuedReactionId: typeof value.queuedReactionId === 'string' ? value.queuedReactionId : undefined };
  } catch { return; }
}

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
    const revisions = keys.map(key => im.inboxSecretRevision?.(prefix + key));
    if (revisions.some(revision => !revision || revision === 'missing')) return;
    const authority = createHash('sha256').update(JSON.stringify([channel, instanceKey, record?.createdAt,
      record?.botId, contextId, ownerId, revisions])).digest('hex');
    return { contextId, ownerId, authority };
  };
}

export interface ImInboxAvailability {
  defer(event: TaskEvent): void;
  clear(): void;
}

export function createDurableImInbox(options: {
  source: string; channel: string; binding(): Binding | undefined;
  boundSessionId?(event: IMMessageEvent): string | undefined | Promise<string | undefined>;
  process(event: IMMessageEvent, prepare: PrepareDurableImReceipt): Promise<void>;
  isInteractionReply(event: IMMessageEvent): boolean | Promise<boolean>;
  groupAuthority?(event: IMMessageEvent): string | undefined;
  guestAuthority?(event: IMMessageEvent): string | undefined;
  applyGate?(event: IMMessageEvent, messageId: string): Promise<boolean>;
  guestQueueLimit?: (event: IMMessageEvent) => number;
  notifyQueued?(event: IMMessageEvent, position: number): Promise<string | null>;
  removeQueuedReaction?(event: IMMessageEvent, reactionId: string): Promise<void>;
  inbox?: () => TaskInboxIngress;
  availability?: (resume: () => Promise<void>) => ImInboxAvailability;
}) {
  const readInbox = options.inbox ?? getTaskInboxIngress;
  let closed = false, requested = false;
  let running: Promise<void> | undefined;
  const activeLanes = new Map<string, Promise<void>>();
  const activeLaneMessages = new Map<string, Set<string>>();
  const rescanLanes = new Set<string>();
  const activeInputs = new Map<string, () => void>();
  const resume = async () => {
    for (const lane of activeLanes.keys()) rescanLanes.add(lane);
    await drain().catch(retryDrain);
  };
  const wake = options.availability?.(resume) ?? new TaskEventInbox<TaskEvent>({
    policy: { eligible: () => !closed, deliver: async () => { await resume(); return { ok: true }; } },
    settleMs: 10_000, availabilitySettleMs: 0, maxAttempts: 1, log,
  });

  function current(binding: Binding, generation: number): void {
    if (closed || !isImAccountGenerationCurrent(generation) || options.binding()?.authority !== binding.authority) throw new Error('IM input authority changed');
  }

  function authority(event: IMMessageEvent, binding: Binding): string | undefined {
    if (!ordinaryInput(event, options.channel, binding)) return;
    const guest = event.speaker?.isOwner === false;
    const guestStamp = guest ? options.guestAuthority?.(event) : undefined;
    if (guest && (!guestStamp || !options.applyGate)) return;
    const needsTransportStamp = !!event.speaker && ['discord', 'telegram'].includes(options.channel);
    const stamp = needsTransportStamp ? options.groupAuthority?.(event) : undefined;
    if (needsTransportStamp && !stamp) return;
    if (guest) return createHash('sha256').update(JSON.stringify([binding.authority, stamp, event.senderId, event.speaker?.id, guestStamp])).digest('hex');
    return stamp ? createHash('sha256').update(JSON.stringify([binding.authority, stamp, event.senderId])).digest('hex') : binding.authority;
  }

  async function notifyQueued(inbox: TaskInboxIngress, row: InboxIngressRecord, position: number, check: () => void) {
    if (!options.notifyQueued) return;
    const latest = await inbox.read(row.source, row.messageId);
    if (!latest || latest.phase !== 'pending') return;
    const input = decode(latest);
    if (!input || input.queuedNotified) return;
    const marked = JSON.stringify({ ...input, queuedNotified: true });
    if (!await inbox.updatePayload(latest, marked, check)) return;
    check();
    const reaction = await options.notifyQueued(input.event, position);
    if (!reaction) return;
    const persisted = await inbox.updatePayload({ ...latest, payload: marked }, JSON.stringify({
      ...input, queuedNotified: true, queuedReactionId: reaction,
    }), check);
    if (!persisted) await options.removeQueuedReaction?.(input.event, reaction);
  }

  async function processRow(inbox: TaskInboxIngress, row: InboxIngressRecord, input: StoredInput, binding: Binding, generation: number): Promise<{ wakeOn: string; target?: string } | undefined> {
    let cancelled = false;
    const check = () => {
      current(binding, generation);
      if (cancelled) throw new Error('IM input cancelled');
      if (authority(input.event, binding) !== row.authority) throw new Error('IM lane authorization changed');
    };
    if (row.phase === 'claimed') {
      if (input.sessionId && input.clientId) await inbox.settleIfDelivered(row, { sessionId: input.sessionId, clientId: input.clientId }, check);
      return;
    }
    if (input.queuedReactionId) {
      const reaction = input.queuedReactionId;
      const payload = JSON.stringify({ ...input, queuedReactionId: undefined, queuedNotified: false });
      if (!await inbox.updatePayload(row, payload, check)) return;
      row = { ...row, payload };
      input = { ...input, queuedReactionId: undefined, queuedNotified: false };
      check();
      await options.removeQueuedReaction?.(input.event, reaction);
    }
    const pending = await inbox.read(row.source, row.messageId);
    check();
    if (!pending || pending.phase !== 'pending') return;
    let sessionId = input.sessionId, awaiting = false, accepted = false;
    const event: IMMessageEvent = { ...input.event, attachments: input.event.attachments.map(a => ({ ...a })), assertCurrent: check,
      delivery: {
        awaitPersistence() { check(); awaiting = true; },
        defer() { check(); awaiting = true; },
        accept() { check(); accepted = true; },
      },
    };
    activeInputs.set(row.messageId, () => { cancelled = true; });
    try {
      await options.process(event, async target => {
        sessionId = target;
        const latest = await inbox.read(row.source, row.messageId);
        if (!latest) throw new Error('IM inbox input missing');
        return prepareStoredImInputReceipt(inbox, latest, target, check);
      });
    } finally {
      activeInputs.delete(row.messageId);
    }
    check();
    const latest = await inbox.read(row.source, row.messageId);
    if (!latest || latest.phase !== 'pending') return;
    if (accepted || !awaiting) { await inbox.settleRecord(latest, check); return; }
    let target = sessionId;
    if (!target && options.boundSessionId) {
      try { target = await Promise.resolve(options.boundSessionId(event)).catch(() => undefined); } catch { target = undefined; }
    }
    return { wakeOn: sessionId ?? options.source, target };
  }

  async function drain(waitForWork = true): Promise<void> {
    requested = true;
    if (closed) return;
    if (running) {
      await running;
      if (!waitForWork) return;
      await Promise.all(activeLanes.values());
      if (requested && !closed) await drain();
      return;
    }
    const generation = captureImAccountGeneration();
    if (generation === null) { requested = false; return; }
    const started: Promise<void>[] = [];
    const operation = runInImAccountGeneration(generation, async () => {
      while (requested && !closed) {
        requested = false;
        const binding = options.binding();
        if (!binding) return;
        const inbox = readInbox();
        const groups = new Map<string, InboxIngressRecord[]>();
        for (const row of await inbox.pending(options.source, true)) {
          const input = decode(row);
          const lane = input ? inputLane(input.event) : JSON.stringify(['invalid', row.messageId]);
          const group = groups.get(lane) ?? [];
          group.push(row);
          groups.set(lane, group);
        }
        for (const [groupLane, rows] of groups) {
          const active = activeLanes.get(groupLane);
          if (active) {
            if (rows.some(row => !activeLaneMessages.get(groupLane)?.has(row.messageId))) rescanLanes.add(groupLane);
            started.push(active);
            continue;
          }
          activeLaneMessages.set(groupLane, new Set(rows.map(row => row.messageId)));
          const task = runInImAccountGeneration(generation, async () => {
              const blockedLanes = new Set<string>();
              const queuedGuests = new Map<string, number>();
              const positions = new Map<string, number>();
              let laneTarget: string | undefined;
              for (let row of rows) {
              const latest = await inbox.read(row.source, row.messageId);
              if (!latest || latest.phase !== row.phase || latest.payload !== row.payload || latest.authority !== row.authority) continue;
              row = latest;
              current(binding, generation);
              const input = decode(row);
              if (!input || authority(input.event, binding) !== row.authority) {
                await inbox.settleRecord(row, () => current(binding, generation));
                continue;
              }
              const lane = inputLane(input.event);
              const check = () => {
                current(binding, generation);
                if (authority(input.event, binding) !== row.authority) throw new Error('IM lane authorization changed');
              };
              const guest = input.event.speaker?.isOwner === false;
              const count = queuedGuests.get(lane) ?? 0;
              if (row.phase === 'pending' && input.gatePending) {
                check();
                if (!await options.applyGate?.(input.event, createHash('sha256').update(JSON.stringify([row.authority, row.messageId])).digest('hex'))) {
                  await inbox.settleRecord(row, check);
                  continue;
                }
                const payload = JSON.stringify({ ...input, gatePending: false });
                if (!await inbox.updatePayload(row, payload, check)) continue;
                row = { ...row, payload };
                input.gatePending = false;
              }
              if (row.phase === 'pending' && guest && count >= (options.guestQueueLimit?.(input.event) ?? Infinity)) {
                await inbox.settleRecord(row, check);
                continue;
              }
              if (blockedLanes.has(lane)) {
                if (row.phase === 'pending') {
                  let pinnedTarget = input.sessionId;
                  if (!pinnedTarget && guest && options.boundSessionId) {
                    try { pinnedTarget = await options.boundSessionId(input.event); } catch { pinnedTarget = undefined; }
                  }
                  if (!pinnedTarget && !guest) {
                    pinnedTarget = laneTarget;
                    if (!pinnedTarget && options.boundSessionId) {
                      try { pinnedTarget = await options.boundSessionId(input.event); } catch { pinnedTarget = undefined; }
                    }
                  }
                  if (pinnedTarget && !guest) laneTarget ??= pinnedTarget;
                  if (pinnedTarget && !input.sessionId) {
                    const pinned = JSON.stringify({ ...input, sessionId: pinnedTarget });
                    if (await inbox.updatePayload(row, pinned, check)) {
                      row = { ...row, payload: pinned };
                      input.sessionId = pinnedTarget;
                    }
                  }
                  if (guest) queuedGuests.set(lane, count + 1);
                  const position = (positions.get(lane) ?? 0) + 1;
                  positions.set(lane, position);
                  await notifyQueued(inbox, row, position, check);
                }
                continue;
              }
              const blocked = await processRow(inbox, row, input, binding, generation);
              if (blocked) {
                blockedLanes.add(lane);
                positions.set(lane, 1);
                if (!laneTarget && !guest) {
                  laneTarget = blocked.target;
                  if (!laneTarget && options.boundSessionId) {
                    try { laneTarget = await options.boundSessionId(input.event); } catch { laneTarget = undefined; }
                  }
                }
                const pinnedTarget = blocked.target ?? laneTarget;
                if (pinnedTarget) laneTarget ??= pinnedTarget;
                if (pinnedTarget && !input.sessionId) {
                  const pinned = JSON.stringify({ ...input, sessionId: pinnedTarget });
                  if (await inbox.updatePayload(row, pinned, check)) {
                    row = { ...row, payload: pinned };
                    input.sessionId = pinnedTarget;
                  }
                }
                await notifyQueued(inbox, row, 1, check);
                if (guest) queuedGuests.set(lane, count + 1);
                wake.defer({ sessionId: blocked.wakeOn, clientId: options.source + ':' + lane, isCurrent: () => !closed && isImAccountGenerationCurrent(generation) });
              }
            }
          }).catch(retryDrain).finally(() => {
            activeLanes.delete(groupLane);
            activeLaneMessages.delete(groupLane);
            if (rescanLanes.delete(groupLane) && !closed) requestDrain();
          });
          activeLanes.set(groupLane, task);
          started.push(task);
        }
      }
    });
    running = operation;
    try { await operation; }
    finally {
      if (running === operation) running = undefined;
      if (requested && !closed) requestDrain();
    }
    if (waitForWork) await Promise.all(started);
  }
  function retryDrain(): void {
    log.warn('durable IM inbox drain deferred');
    const generation = captureImAccountGeneration();
    if (closed || generation === null) return;
    wake.defer({ sessionId: options.source, clientId: options.source, isCurrent: () => !closed && isImAccountGenerationCurrent(generation) });
  }
  function requestDrain(): void { void drain(false).catch(retryDrain); }

  return {
    async admit(event: IMMessageEvent): Promise<boolean> {
      const generation = captureImAccountGeneration();
      if (generation === null || closed) return false;
      const binding = options.binding();
      if (!binding || await options.isInteractionReply(event)) return false;
      const stamp = authority(event, binding);
      if (!stamp) return false;
      return runInImAccountGeneration(generation, async () => {
        event.assertCurrent?.(); current(binding, generation);
        const inbox = readInbox();
        const messageId = inboxMessageId(event);
        const existing = await inbox.read(options.source, messageId);
        if (existing && existing.authority !== stamp) {
          current(binding, generation);
          if (existing.phase === 'pending') await inbox.settleRecord(existing, () => current(binding, generation));
          return true;
        }
        const aliases = options.channel === 'telegram' ? (event.inboxAliases ?? []).map(alias => {
          if (decodeTelegramMessageId(alias).chatId !== event.chatId) throw new Error('IM aggregate identity changed');
          return inboxMessageId({ contextId: event.contextId, messageId: alias });
        }) : [];
        const targetSessionId = await Promise.resolve(options.boundSessionId?.(event)).catch(() => undefined);
        await inbox.retain(options.source, messageId, stamp,
          encode(event, Boolean(event.speaker && options.applyGate), targetSessionId), aliases);
        event.admissionCommitted?.();
        current(binding, generation);
        if (authority(event, binding) !== stamp) throw new Error('IM lane authorization changed');
        requestDrain();
        return true;
      });
    },
    async retained(contextId: string, ids: string[]): Promise<string[]> {
      const generation = captureImAccountGeneration(), binding = options.binding();
      if (generation === null || !binding || closed || contextId !== binding.contextId) throw new Error('IM input binding changed');
      const keys = ids.map(messageId => inboxMessageId({ contextId, messageId }));
      const known = new Set(await readInbox().retainedIdentities(options.source, keys));
      current(binding, generation);
      return ids.filter((_, index) => known.has(keys[index]!));
    },
    restore() { wake.clear(); return resume(); },
    async pendingGuests(event: IMMessageEvent): Promise<number> {
      const generation = captureImAccountGeneration(), binding = options.binding();
      if (generation === null || !binding || closed) return 0;
      let count = 0;
      for (const row of await readInbox().pending(options.source)) {
        current(binding, generation);
        const input = decode(row);
        if (input?.event.speaker?.isOwner === false && inputLane(input.event) === inputLane(event) &&
            authority(input.event, binding) === row.authority) count++;
      }
      return count;
    },
    async cancelPending(event: IMMessageEvent): Promise<number> {
      const generation = captureImAccountGeneration(), binding = options.binding();
      if (generation === null || !binding || closed || event.contextId !== binding.contextId || (!event.speaker ? event.senderId !== binding.ownerId : !event.speaker.isOwner || event.speaker.id !== binding.ownerId)) return 0;
      const inbox = readInbox(); let count = 0;
      const check = () => current(binding, generation);
      const settleCancel = async (row: InboxIngressRecord): Promise<{ event: IMMessageEvent; reactionId?: string } | undefined> => {
        const input = decode(row);
        if (!input || inputLane(input.event) !== inputLane(event)) return;
        check();
        if (authority(input.event, binding) !== row.authority) return;
        if (await inbox.settleRecord(row, check)) return { event: input.event, reactionId: input.queuedReactionId };
        const latest = await inbox.read(row.source, row.messageId);
        if (!latest || latest.phase !== 'pending' || latest.payload === row.payload) return;
        const fresh = decode(latest);
        if (!fresh || inputLane(fresh.event) !== inputLane(event)) return;
        check();
        if (authority(fresh.event, binding) !== latest.authority) return;
        return await inbox.settleRecord(latest, check) ? { event: fresh.event, reactionId: fresh.queuedReactionId } : undefined;
      };
      for (const row of await inbox.pending(options.source)) {
        const settled = await settleCancel(row);
        if (!settled) continue;
        activeInputs.get(row.messageId)?.();
        count++;
        if (settled.reactionId) {
          current(binding, generation);
          await options.removeQueuedReaction?.(settled.event, settled.reactionId);
        }
      }
      requestDrain();
      return count;
    },
    close() { closed = true; wake.clear(); },
  };
}
