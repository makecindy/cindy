import { createDurableImInbox, durableImBinding, type PrepareDurableImReceipt } from './durableImInbox';
import { bindingStore } from '../binding';
import { findImQuestionReply, isExplicitImQuestionReply, isKnownImQuestionQuote, imQuestionRespondent } from './questionPresentation';

import type { IMMessageEvent, InteractiveCardSpec, TextChannelIM } from '@cindy/im';
import { buildInboundMessageFacts, reactToMessageAutomatically } from '@cindy/im';
import { decodeDingTalkLaneUserId, decodeWecomLane } from '@cindy/im';
import { receivedHistoryScope, recordReceivedImageMessage } from './receivedImageHistory';

import { createLogger } from '../../logger';
import {
  captureImAccountGeneration,
  isImAccountScopeClosedError,
  runInImAccountGeneration,
  type ImAccountGeneration,
} from '../accountBoundary';

import { exitControl, getDirectPicker, getControlScope, isInControl } from './controlState';
import { isCommandAuthorized, isStopCommand } from './controlCommands';
import type { ImSlashHandlers } from './slashCommands';
import { looksLikeSlashCommand } from './slashCommands';
import { tokenizeBotCommand } from './botCommands';
import type { ImRunAgentTurnArgs, ImTurnRunner } from './turnRunner';
import type { ImChannelAdapter } from './types';
import type { ImRuntimePorts } from './runtimePorts.js';
import type { PersonalGuestGate } from './guestGate';
import { IM_CHAT_MEMBER_QUEUE_LIMIT } from '../../../shared/imChatSettings.js';
import { describeInteractionSource } from './interactionSource';
import { buildImReplyContextBlock } from './replyContext';
import { captureImContext } from '../../../shared/imMessageSource';
import { imChannelNoteSourceFromEvent, imMessageOriginFor, type ImChannelNoteSource } from './channelNote';
import { isLaneTurnScopeChannel, type ChannelToolScope } from './channelToolScope';
import {
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  subscriptionAccountErrorNotice,
  terminalErrorText,
} from './turnRetryNotice';

export { isStopCommand } from './controlCommands';

function messageIsInThread(adapter: ImChannelAdapter, event: IMMessageEvent): boolean {
  if (event.groupContextLane) return event.groupContextLane.threadId !== '';
  const lane = adapter.companionLane?.(event.senderId);
  return lane?.kind === 'group' && lane.threadId !== '';
}

function isCommandInput(event: IMMessageEvent): boolean {
  return event.text.length > 0 && event.attachments.length === 0 && event.unsupported.length === 0 &&
    (isStopCommand(event.text) || looksLikeSlashCommand(event.text));
}

export function createMessageHandler(
  adapter: ImChannelAdapter,
  slash: ImSlashHandlers,
  turnRunner: ImTurnRunner,
  options: {
    guestGate?: PersonalGuestGate;
    instanceKey?: string;
    runInbound?: ImRuntimePorts['runInbound'];
  } = {},
): (im: TextChannelIM) => () => void {
  const { ui, channel, threadScoped } = adapter;
  const runInbound: NonNullable<ImRuntimePorts['runInbound']> = options.runInbound ?? ((_, operation) => operation());
  const richIm = adapter.output?.kind === 'rich-card' ? adapter.output.im : null;

  async function consumeOpenerWithText(userId: string, text: string): Promise<boolean> {
    if (!richIm?.consumePendingOpenerCard) return false;
    try {
      return await richIm.consumePendingOpenerCard(userId, text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`consumePendingOpenerCard failed (fallback to normal send): ${msg}`);
      return false;
    }
  }

  const log = createLogger(`im:${channel}:msg`);

  const userLocks = new Map<string, Promise<void>>();
  let durable: ReturnType<typeof createDurableImInbox> | undefined;
  const isPrivateRoot = (event: IMMessageEvent) =>
    channel === 'feishu' && event.scopeKey?.startsWith('feishu-root:');

  async function ackProcessingEarly(
    im: TextChannelIM,
    messageId: string,
  ): Promise<string | null> {
    try {
      return await reactToMessageAutomatically(im, messageId, adapter.processingEmoji);
    } catch {
      return null;
    }
  }

  async function processOne(
    im: TextChannelIM,
    event: IMMessageEvent,
    accountGeneration: ImAccountGeneration,
    prepareDurableReceipt?: PrepareDurableImReceipt,
  ): Promise<void> {
    if (event.delivery?.isCancelled?.()) return;
    event.assertCurrent?.();
    log.info(
      `processOne sender=...${event.senderId.slice(-8)} chat=...${event.chatId.slice(-8)} ` +
        `textLen=${event.text.length} att=${event.attachments.length} unsupported=${event.unsupported.length}`,
    );

    const pureTextCommandInput =
      event.text.length > 0 && event.attachments.length === 0 && event.unsupported.length === 0;
    const commandLike = isCommandInput(event);
    if (commandLike && !isCommandAuthorized(event)) {
      log.info(
        `dropped non-owner command sender=...${event.senderId.slice(-8)} ` +
          `speaker=...${(event.speaker?.id ?? '').slice(-8)}`,
      );
      return;
    }

    if (options.guestGate && event.speaker) {
      if (event.speaker.isOwner === true) {
        if (!prepareDurableReceipt) await options.guestGate.ownerSpoke(event);
      } else if (!prepareDurableReceipt && !(await options.guestGate.admit(event, async (text) => {
        await im.sendMarkdownText(event.senderId, text, { threadTs: event.scopeKey });
      }))) {
        log.info(
          `dropped group member message sender=...${event.senderId.slice(-8)} ` +
            `speaker=...${event.speaker.id.slice(-8)}`,
        );
        return;
      }
    }

    const privateRoot = isPrivateRoot(event);
    if (event.replyThread) {
      event = { ...event, scopeKey: event.scopeKey?.startsWith('feishu-topic:') || privateRoot ? event.scopeKey : event.replyThread.rootMessageId };
    }
    let notificationSessionId: string | undefined;
    if (event.replyThread && adapter.resolveNotificationReply) {
      try {
        notificationSessionId = (await adapter.resolveNotificationReply(event)) ?? undefined;
        if (notificationSessionId && privateRoot) {
          const { rootMessageId, threadId } = event.replyThread;
          event = { ...event, scopeKey: ['feishu-topic', rootMessageId, threadId, event.chatId].join(':') };
        }
      } catch (error) {
        if (isImAccountScopeClosedError(error)) throw error;
        log.warn('notification reply route unavailable');
        await im.sendMarkdownText(event.senderId, adapter.notificationReplyText!.unavailable, {
          threadTs: event.scopeKey,
        });
        return;
      }
      if (notificationSessionId && pureTextCommandInput && looksLikeSlashCommand(event.text)) {
        await im.sendMarkdownText(event.senderId, adapter.notificationReplyText!.commands, { threadTs: event.scopeKey });
        return;
      }
    }

    const turnScope = event.replyThread || privateRoot || threadScoped ? event.scopeKey : undefined;
    const blockedByControl = threadScoped
      ? isInControl(event.contextId, event.senderId) &&
        (!event.threadTs || event.threadTs === getControlScope(event.contextId, event.senderId))
      : isInControl(event.contextId, event.senderId);
    const directChat = channel === 'feishu' && event.senderId.startsWith('ou_') && !event.speaker;
    const command = blockedByControl && directChat && !notificationSessionId &&
      pureTextCommandInput && looksLikeSlashCommand(event.text)
      ? tokenizeBotCommand(event.text).definition?.command
      : undefined;
    const recovery = (command === 'ctr' || command === 'exctr') &&
      !getDirectPicker(event.contextId, event.senderId)?.finishing;
    if (recovery) exitControl(event.contextId, event.senderId);
    if (blockedByControl && !notificationSessionId && !recovery) {
      log.info(
        `dropped (in /ctr) sender=...${event.senderId.slice(-8)} bot=...${event.contextId.slice(-8)}`,
      );
      try {
        await im.sendMarkdownText(event.senderId, ui.agent.controlInProgress, {
          threadTs: event.scopeKey,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`controlInProgress notice failed (non-fatal): ${msg}`);
      }
      return;
    }

    if (pureTextCommandInput && (isStopCommand(event.text) ||
      ((event.delivery || durable) && event.text.trim().toLowerCase() === '/stop'))) {
      let reply: string;
      let droppedExternal = 0;
      let cancellationError: string | undefined;
      try {
        droppedExternal = event.delivery?.cancelPending?.() ?? 0;
        if (durable) droppedExternal += await durable.cancelPending(event);
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        cancellationError = err instanceof Error ? err.message : String(err);
        log.error(`cancelPending threw: ${cancellationError}`);
      }
      try {
        const result = await turnRunner.stopActiveTurn({
          botContextId: event.contextId,
          userId: event.senderId,
          scopeKey: turnScope,
          ...(notificationSessionId ? { notificationSessionId } : {}),
        });
        reply = result.stopped || droppedExternal > 0
          ? ui.agent.stopDone(result.droppedQueued + droppedExternal) : ui.agent.stopIdle;
        log.info(
          `!stop handled sender=...${event.senderId.slice(-8)} stopped=${result.stopped} dropped=${result.droppedQueued}`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`stopActiveTurn threw: ${msg}`);
        reply = ui.agent.sendInternalError(msg);
      }
      if (cancellationError !== undefined) reply += `\n\n${ui.agent.sendInternalError(cancellationError)}`;
      const openerConsumed = event.groupContextLane
        ? await consumeOpenerWithText(event.senderId, reply)
        : false;
      if (!openerConsumed) {
        try {
          await im.sendMarkdownText(event.senderId, reply, {
            threadTs: event.scopeKey,
            fallbackOpenerId: richIm?.takeNotedFallbackOpenerId?.(event.senderId, 'markdown'),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`!stop reply failed (non-fatal): ${msg}`);
        }
      }
      return;
    }

    if (pureTextCommandInput && looksLikeSlashCommand(event.text)) {
      const consumeCard = event.groupContextLane
        ? richIm?.consumePendingOpenerCard?.bind(richIm)
        : undefined;
      const consumeAsCard = event.groupContextLane
        ? richIm?.consumePendingOpenerAsCard?.bind(richIm)
        : undefined;
      const sink = consumeCard
        ? {
            used: false,
            async withMarkdown(userId: string, markdown: string): Promise<boolean> {
              if (this.used) return false;
              const ok = await consumeCard(userId, markdown);
              if (ok) this.used = true;
              return ok;
            },
            async withCard(userId: string, spec: InteractiveCardSpec): Promise<boolean> {
              if (this.used) return false;
              const ok = (await consumeAsCard?.(userId, spec)) ?? false;
              if (ok) this.used = true;
              return ok;
            },
          }
        : undefined;
      try {
        await slash.handleSlashCommand(event.text, {
          botContextId: event.contextId,
          userId: event.senderId,
          ...((event.replyThread || privateRoot) && event.scopeKey ? { scopeKey: event.scopeKey } : {}),
          ...(directChat ? { directChat: { chatId: event.chatId, generation: accountGeneration } } : {}),
          ...(durable ? { cancelPendingInputs: () => durable!.cancelPending(event) } : {}),
          consumePendingOpener: sink,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`slash command threw: ${msg}`);
        const errorText = ui.agent.sendInternalError(msg);
        let openerConsumed = false;
        if (sink) {
          try {
            openerConsumed = await sink.withMarkdown(event.senderId, errorText);
          } catch {
            openerConsumed = false;
          }
        }
        if (!openerConsumed) {
          try {
            await im.sendMarkdownText(event.senderId, errorText, {
              threadTs: event.scopeKey,
              fallbackOpenerId: richIm?.takeNotedFallbackOpenerId?.(event.senderId, 'markdown'),
            });
          } catch {
          }
        }
      }
      return;
    }

    const skipAmbient = async (): Promise<boolean> => {
      if (event.ambient !== true || !adapter.ambientTurnGate) return false;
      let verdict: 'proceed' | 'skip' = 'proceed';
      try {
        verdict = await adapter.ambientTurnGate(event);
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`ambientTurnGate failed (proceeding): ${msg}`);
      }
      if (verdict === 'skip') {
        log.info(
          `ambient skipped by judge sender=...${event.senderId.slice(-8)} msg=...${event.messageId.slice(-8)}`,
        );
        return true;
      }
      return false;
    };

    if (channel === 'imessage' && event.ambient === true && adapter.ambientTurnGate && await skipAmbient()) return;

    const hasContent = event.text.length > 0 || event.attachments.length > 0
      || event.unsupported.some(entry => entry.retrievable);
    const reportedUnsupported = event.unsupported.filter(entry => !entry.retrievable);

    if (!hasContent && !event.invoked && !event.replyContext && event.unsupported.length > 0) {
      const notice = ui.agent.unsupportedOnly(event.unsupported);
      const openerConsumed = event.groupContextLane
        ? await consumeOpenerWithText(event.senderId, notice)
        : false;
      if (!openerConsumed) {
        try {
          await im.sendText(event.senderId, notice, {
            threadTs: event.scopeKey,
            fallbackOpenerId: richIm?.takeNotedFallbackOpenerId?.(event.senderId, 'markdown'),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`unsupportedOnly send failed (non-fatal): ${msg}`);
        }
      }
      return;
    }

    if (!hasContent && !event.invoked && !event.replyContext) {
      return;
    }

    const notifyUnsupported = async () => {
      if (!reportedUnsupported.length) return;
      try {
        await im.sendText(event.senderId, ui.agent.unsupportedNotice(reportedUnsupported), {
          threadTs: event.scopeKey,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`unsupportedNotice send failed (non-fatal): ${msg}`);
      }
    };
    if (!event.delivery) await notifyUnsupported();

    if (channel !== 'imessage' && event.ambient === true && adapter.ambientTurnGate && await skipAmbient()) return;

    const channelNoteSourcePromise: Promise<ImChannelNoteSource | null> = (async () => {
      try {
        return adapter.channelNoteSourceFor
          ? await adapter.channelNoteSourceFor(event)
          : imChannelNoteSourceFromEvent(event);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`channelNoteSourceFor failed (note omitted): ${msg}`);
        return null;
      }
    })();
    let prepared: Awaited<ReturnType<NonNullable<ImChannelAdapter['prepareAgentTurnText']>>> = null;
    let handedOverAck: Promise<string | null> | null | undefined;
    let prePersisted: { sessionId: string; clientId: string } | null = null;
    const groupHistoryAccess =
      adapter.groupHistoryAccessFor?.(event) ??
      (() => {
        if (!['wecom', 'dingtalk', 'discord'].includes(channel)) return undefined;
        const chatId =
          channel === 'wecom'
            ? decodeWecomLane(event.senderId).targetId
            : channel === 'dingtalk'
              ? (decodeDingTalkLaneUserId(event.senderId)?.conversationId ?? event.chatId)
              : event.chatId;
        return chatId ? receivedHistoryScope(channel, event.contextId, chatId) : undefined;
      })();
    if (groupHistoryAccess && channel !== 'telegram' && !event.protectedContent) {
      const messageId =
        channel === 'discord' && event.messageId.startsWith(`${event.chatId}|`)
          ? event.messageId.slice(event.chatId.length + 1)
          : event.messageId;
      await recordReceivedImageMessage({
        scope: groupHistoryAccess,
        messageId,
        text: event.text,
        attachments: event.attachments,
        author: event.speaker?.name,
        chatName: event.interactionSource?.chatName,
      }).catch(() => log.warn('received image history indexing failed'));
    }
    const turnPermissionPolicy = adapter.turnPermissionPolicyFor?.(event);
    const requesterIsOwner = turnPermissionPolicy?.autoReviewContext
      ? turnPermissionPolicy.autoReviewContext.requesterAuthority === 'owner'
      : isCommandAuthorized(event);
    if (adapter.prepareAgentTurnText) {
      if (!adapter.queuedEmoji) handedOverAck = event.messageId ? ackProcessingEarly(im, event.messageId) : null;
      try {
        if (!notificationSessionId && !event.delivery) {
          event.assertCurrent?.();
          prePersisted =
            (await turnRunner.persistInboundUserMessageEarly?.({
              botContextId: event.contextId,
              userId: event.senderId,
              scopeKey: turnScope,
              text: event.text,
              attachments: event.attachments,
              requesterIsOwner,
              ...(event.protectedContent === true ? { protectedContent: true } : {}),
              ...(() => {
                const messageOrigin = imMessageOriginFor(event, null);
                return messageOrigin ? { messageOrigin } : {};
              })(),
            })) ?? null;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`early user-message persist failed (non-fatal): ${msg}`);
      }
      try {
        prepared = await adapter.prepareAgentTurnText(event);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`prepareAgentTurnText failed (degraded to raw text): ${msg}`);
      }
    }
    const channelNoteSource = await channelNoteSourcePromise;
    const messageOrigin = imMessageOriginFor(event, channelNoteSource);
    try {
      event.assertCurrent?.();
      const isCompanionTurn = Boolean(turnRunner.companionBotIdFor?.(event.contextId));
      const fallbackRequesterIsOwner = turnPermissionPolicy?.autoReviewContext
        ? turnPermissionPolicy.autoReviewContext.requesterAuthority === 'owner'
        : event.speaker?.isOwner === true;
      const fallbackChatId = event.chatId?.trim() || event.senderId?.trim() || '';
      const channelToolScope: ChannelToolScope | undefined = adapter.channelToolScopeFor
        ? adapter.channelToolScopeFor(event)
        : isLaneTurnScopeChannel(channel) && fallbackChatId
          ? {
              channel,
              botId: event.contextId,
              laneUserId: event.senderId,
              chatId: fallbackChatId,
              chatKind: channelNoteSource?.chatKind ?? (event.speaker ? 'group' : 'direct'),
              requesterIsOwner: fallbackRequesterIsOwner,
              companion: isCompanionTurn,
              assertCurrent: () => {
                event.assertCurrent?.();
                if (event.delivery?.isCancelled?.() === true) {
                  throw new Error('IM_INPUT_CANCELLED');
                }
                if (Boolean(turnRunner.companionBotIdFor?.(event.contextId)) !== isCompanionTurn) {
                  throw new Error('IM_SCOPE_COMPANION_CHANGED');
                }
              },
            }
          : undefined;
      const fallbackReplyPrefix = !adapter.prepareAgentTurnText && event.replyContext
        ? buildImReplyContextBlock(event.replyContext, event.text)
        : '';
      const deliveredReply = prepared?.replyContext ??
        (!adapter.prepareAgentTurnText ? event.replyContext : undefined);
      const resolvedRequesterIsOwner =
        adapter.channelToolScopeFor && channelToolScope
          ? channelToolScope.requesterIsOwner && requesterIsOwner
          : requesterIsOwner;
      const turnArgs: ImRunAgentTurnArgs = {
        ...(event.assertCurrent ? { beforeProviderStart: async () => { event.assertCurrent?.(); } } : {}),
        isInputCurrent: () => {
          try {
            event.assertCurrent?.();
            return event.delivery?.isCancelled?.() !== true;
          } catch {
            return false;
          }
        },
        ...(notificationSessionId ? {
          notificationSessionId,
          revalidateNotificationReply: async () => {
            if (await adapter.resolveNotificationReply!(event) !== notificationSessionId) {
              throw new Error('Notification reply identity changed before dispatch');
            }
          },
        } : {}),
        botContextId: event.contextId,
        userId: event.senderId,
        userMessageId: event.messageId,
        sourceDescription: describeInteractionSource(event),
        requesterIsOwner: resolvedRequesterIsOwner,
        questionRespondentId: imQuestionRespondent(event),
        ...(channelNoteSource ? { channelNoteSource } : {}),
        ...(messageOrigin ? { messageOrigin } : {}),
        text: event.text,
        ...(event.protectedContent === true ? { protectedContent: true } : {}),
        ...(!prepareDurableReceipt && event.speaker?.isOwner === false && durable
          ? { pendingDurableGuests: await durable.pendingGuests(event) } : {}),
        ...(turnPermissionPolicy ? { turnPermissionPolicy } : {}),
        ...(groupHistoryAccess ? { groupHistoryAccess } : {}),
        ...(channelToolScope ? { channelToolScope } : {}),
        ...(handedOverAck !== undefined ? { ackReactionIdPromise: handedOverAck } : {}),
        ...(event.groupContextLane
          ? {
              onEarlyReject: async (reason: string, text: string) => {
                void reason;
                return consumeOpenerWithText(event.senderId, text);
              },
            }
          : {}),
        ...(prePersisted ? { prePersistedUserMessage: prePersisted } : {}),
        agentText: buildInboundMessageFacts({
          text: event.text,
          invoked: event.invoked,
          hasReply: !!deliveredReply,
          inThread: messageIsInThread(adapter, event),
          attachmentCount: event.attachments.length + (prepared?.contextAttachments?.length ?? 0),
          unavailable: [
            ...event.unsupported.map((entry) => `${entry.type}：${entry.label}`),
            ...(deliveredReply?.unavailableAttachments ?? []),
          ],
        }) + (prepared?.agentText ?? `${fallbackReplyPrefix}${event.text}`),
        ...(prepared?.contextSnapshot ? { contextSnapshot: prepared.contextSnapshot } : fallbackReplyPrefix
          ? { contextSnapshot: captureImContext({ replyPrefix: fallbackReplyPrefix, replyMessageCount: 1 }) } : {}),
        ...(prepared?.contextAttachments?.length
          ? { contextAttachments: prepared.contextAttachments }
          : {}),
        ...(prepared?.commit
          ? {
              onRouteResolved: async () => {
                await prepared?.commit?.();
              },
            }
          : {}),
        attachments: event.attachments,
        ...(deliveredReply ? { replyContext: deliveredReply } : {}),
        scopeKey: turnScope,
        trackBackgroundTask: (operation) => {
          void runInbound(channel, check => runInImAccountGeneration(accountGeneration, () => {
            if (check) {
              check();
              event.assertCurrent?.();
            }
            return operation();
          }).catch((err) => {
            if (isImAccountScopeClosedError(err)) {
              log.info(`drop background task from stale account generation channel=${channel}`);
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`account-scoped background task failed (non-fatal): ${msg}`);
          }));
        },
      };
      if (event.delivery) {
        event.delivery.awaitPersistence();
        const dispatch = await turnRunner.dispatchAgentTurn({
          ...turnArgs, queueMode: 'external',
          ...(prepareDurableReceipt ? { prepareInputReceipt: prepareDurableReceipt } : adapter.prepareInputReceipt ? { prepareInputReceipt: (sessionId: string) => adapter.prepareInputReceipt!(event, sessionId) } : {}),
          beforeProviderStart: async () => {
            event.assertCurrent?.();
            event.delivery!.awaitPersistence();
            if (event.delivery!.isCancelled?.()) throw new Error('IM_INPUT_CANCELLED');
          },
        });
        if (dispatch.kind === 'busy') {
          if (dispatch.reason === 'guest_queue_full') event.delivery.accept();
          else if (dispatch.reason !== 'receipt_uncertain') event.delivery.defer();
        }
        else if (dispatch.kind === 'rejected' && dispatch.reason === 'aborted') event.delivery.accept();
        else if (dispatch.kind === 'rejected') {
          const text = dispatch.notice ?? (dispatch.reason === 'missing_auth' ? ui.agent.apiKeyMissing
            : dispatch.reason === 'companion_unavailable'
              ? ui.agent.companionUnavailable?.(dispatch.reason) ?? ui.agent.runtimeError(dispatch.reason)
              : ui.agent.sendInternalError(dispatch.reason));
          try {
            await im.sendText(event.senderId, text, { threadTs: event.scopeKey });
            event.delivery.accept();
          } catch {
            event.delivery.defer();
          }
        }
        else await notifyUnsupported();
      } else {
        await turnRunner.runAgentTurn(turnArgs);
      }
    } catch (err) {
      if (event.delivery?.isCancelled?.()) return;
      try { event.assertCurrent?.(); }
      catch {
        const reactionId = await handedOverAck;
        if (reactionId) await im.removeMessageReaction?.(event.messageId, reactionId).catch(() => undefined);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`runAgentTurn threw: ${msg}`);
      if (isImAccountScopeClosedError(err)) throw err;
      const friendlyError = !notificationSessionId
        ? subscriptionAccountErrorNotice(err) ?? (
            isQuotaExhaustionFailure(err) || isRemoteAgentFailure(err)
              ? terminalErrorText(err, { surface: 'personal', supportsModelCommand: richIm !== null })
              : null
          )
        : null;
      const errorText = notificationSessionId
        ? adapter.notificationReplyText!.unavailable
        : friendlyError ?? ui.agent.sendInternalError(msg);
      const openerConsumed = event.groupContextLane
        ? await consumeOpenerWithText(event.senderId, errorText)
        : false;
      if (!openerConsumed) {
        try {
          await im.sendText(event.senderId, errorText, {
            threadTs: event.scopeKey,
            fallbackOpenerId: richIm?.takeNotedFallbackOpenerId?.(event.senderId, 'markdown'),
          });
        } catch {
        }
      }
    }
  }

  return function attachMessageHandler(im: TextChannelIM): () => void {
    function enqueue(source: IMMessageEvent, prepare?: PrepareDurableImReceipt): Promise<void | boolean> | undefined {
      return runInbound(channel, check => {
        const event = check ? { ...source, assertCurrent() { check(); source.assertCurrent?.(); } } : source;

      const accountGeneration = captureImAccountGeneration();
      if (accountGeneration === null) {
        log.info(`drop inbound message after account boundary closed channel=${channel}`);
        return;
      }
      const commandLike = isCommandInput(event);
      const answer = prepare || commandLike ? undefined : findImQuestionReply(im, event, () => {
        const policyAuthority = adapter.turnPermissionPolicyFor?.(event)?.autoReviewContext?.requesterAuthority;
        if (policyAuthority) return policyAuthority;
        const scope = adapter.channelToolScopeFor?.(event);
        if (scope) return scope.requesterIsOwner ? 'owner' : 'guest';
        return undefined;
      });
      if (answer || (!prepare && isExplicitImQuestionReply(event.text))) {
        event.delivery?.accept();
        return answer ? answer().catch(() => log.warn('IM question reply failed')) : undefined;
      }
      const key = `${event.contextId}:${event.senderId}:${(threadScoped || isPrivateRoot(event)) ? (event.scopeKey ?? '') : ''}`;
      const prev = userLocks.get(key) ?? Promise.resolve();
      const process = () => prev
        .catch(() => {
        })
        .then(() =>
          runInImAccountGeneration(accountGeneration, async () => {
            if (!prepare && !commandLike && event.replyContext?.messageId && await isKnownImQuestionQuote(im, event)) { event.delivery?.accept(); return; }
            await processOne(im, event, accountGeneration, prepare);
          }).catch((err) => {
            if (prepare) throw err;
            if (isImAccountScopeClosedError(err)) {
              log.info(`drop inbound message from stale account generation channel=${channel}`);
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`processOne threw: ${msg}`);
          }),
        );
      const work = turnRunner.withInputAttempt ? turnRunner.withInputAttempt(process) : process();
      userLocks.set(key, work);
      const cleanup = () => { if (userLocks.get(key) === work) userLocks.delete(key); };
      void work.then(cleanup, cleanup);
      return work;
      });
    }
    const offMessage = im.onMessage((event) => enqueue(event));
    const instanceKey = options.instanceKey;
    if (!instanceKey || !im.installInboundAdmission) return offMessage;
    const binding = durableImBinding(im, channel, instanceKey);
    if (!binding) return offMessage;
    durable = createDurableImInbox({
      availability: turnRunner.createInboxAvailability,
      groupAuthority: event => im.inboxGroupAuthority?.(event),
      guestAuthority: event => {
        const companion = turnRunner.companionBotIdFor?.(event.contextId);
        return companion ? `companion:${companion}` : options.guestGate?.authority?.(event);
      },
      applyGate: async (event, messageId) => {
        if (turnRunner.companionBotIdFor?.(event.contextId)) return true;
        if (event.speaker?.isOwner) {
          await options.guestGate?.ownerSpoke(event);
          return true;
        }
        return options.guestGate?.admit(event, async text => {
          await im.sendMarkdownText(event.senderId, text, { threadTs: event.scopeKey });
        }, messageId) ?? false;
      },
      guestQueueLimit: event => turnRunner.companionBotIdFor?.(event.contextId) ? Infinity : Math.max(0, IM_CHAT_MEMBER_QUEUE_LIMIT - (turnRunner.countVolatileGuests?.(event.senderId, event.scopeKey) ?? 0)),
      notifyQueued: adapter.silentQueue ? undefined : async (event, position) => {
        try {
          if (adapter.queuedEmoji) return await im.reactToMessage?.(event.messageId, adapter.queuedEmoji) ?? null;
          await im.sendMarkdownText(event.senderId, ui.agent.queuedNotice(position), {
            threadTs: event.scopeKey, replyToMessageId: event.messageId,
          });
        } catch { log.warn('IM queued notice failed'); }
        return null;
      },
      removeQueuedReaction: async (event, reaction) => {
        await im.removeMessageReaction?.(event.messageId, reaction).catch(() => undefined);
      },
      channel, source: `im:${instanceKey}`,
      binding,
      boundSessionId: async event => {
        if (event.speaker?.isOwner === false || (event.replyThread && adapter.resolveNotificationReply)) return;
        const scopeKey = event.replyThread || threadScoped ? event.scopeKey : undefined;
        const bound = bindingStore.get({ channel, botContextId: event.contextId, userId: event.senderId,
          ...(scopeKey ? { scopeKey } : {}) });
        if (bound) return bound;
        return (await turnRunner.peekTargetSessionId?.(event.contextId, event.senderId, scopeKey)) ?? undefined;
      },
      isInteractionReply: async event => isInControl(event.contextId, event.senderId) || isExplicitImQuestionReply(event.text) || Boolean(findImQuestionReply(im, event)) || await isKnownImQuestionQuote(im, event),
      process: async (event, prepare) => {
        event.assertCurrent?.();
        im.restoreInboxInput?.(event);
        try {
          const work = enqueue(event, prepare);
          if (!work) throw new Error('IM account closed');
          await work;
        } finally {
          try { event.assertCurrent?.(); im.releaseInboxInput?.(event); }
          catch { }
        }
      },
    });
    const offAdmission = im.installInboundAdmission(event => durable!.admit(event), (context, ids) => durable!.retained(context, ids));
    const restore = () => { void durable?.restore().catch(() => log.warn('durable IM inbox restore deferred')); };
    const offStatus = im.onStatusChange(status => { if (status.kind === 'connected') restore(); });
    if (im.getStatus().kind === 'connected') restore();
    return () => { offAdmission(); offStatus(); offMessage(); durable?.close(); };
  };
}
