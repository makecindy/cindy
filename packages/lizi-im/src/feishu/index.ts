
import { ConnectionRetry } from '../connectionRetry.js';
import type { FileDeliveryPayload } from './fileDeliveryLedger.js';
import { BaseIM } from '../BaseIM.js';
import { processingReaction } from '../processingReactions.js';
import type { ChannelIM } from '../channelIM.js';
import type {
  IMHost,
  IMCardActionEvent,
  IMMessageEvent,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from '../types.js';

import {
  bindScope,
  createFeishuScope,
  registerDefaultScope,
  runInScope,
  type FeishuScope,
} from './moduleScope.js';
import * as wsClient from './wsClient.js';
import * as storage from './storage.js';
import * as ownerGuard from './ownerGuard.js';
import { feishuEvents } from './events.js';
import {
  cancelAppRegistration,
  clearAndDisconnect,
  reconnectSavedCredentials,
  registerFeishuIpc,
  saveAndConnect,
} from './ipc.js';
import * as outbound from './outbound.js';
import * as streamingText from './streamingText.js';
import * as textReply from './textReply.js';
import { resolveFeishuMediaUrl } from './mediaCache.js';
import { downloadAttachments, type DownloadResult } from './attachmentDownloader.js';
import { parseIncoming, type AttachmentRef } from './incomingContent.js';

const CONNECTED_FLUSH_RETRY_DELAYS_MS = [100, 300, 900, 2700] as const;

export interface FeishuIMOptions {
  secretKeyPrefix?: string;
  ipc?: boolean;
  guests?: boolean | ((chatId: string) => boolean);
  shouldAnnounceLifecycle?: () => boolean;
  redactRestErrors?: boolean;
  /**
   * 回答形态: card(默认, 流式卡片) / text(纯文本, 整段一次发送)。
   *
   * 传 getter 而不是值: 渠道设置改动后下一轮就生效, 不用重连传输层。
   * 缺省 = card, 存量行为不变。
   */
  replyFormat?: () => FeishuReplyFormat;
}

/** 飞书回答形态。text 只改变回答的呈现, 不影响授权卡等交互卡片。 */
export type FeishuReplyFormat = 'card' | 'text';

export class FeishuIM extends BaseIM implements ChannelIM {
  readonly scope: FeishuScope;
  /** 回答形态(缺省 card)。每轮现读, 设置改了不必重连。 */
  private readonly replyFormatOption: () => FeishuReplyFormat;
  private readonly offImStatus: () => void;
  private flushChain: Promise<void> = Promise.resolve();
  private readonly flushingOpenerConsumes = new Map<
    string,
    Promise<{ messageId: string } | null>
  >();
  private readonly completedOpenerConsumes = new Map<string, { messageId: string }>();
  private readonly completedOpenerConsumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingFallbackOpenerIds = new Map<
    string,
    { userId: string; kind: 'markdown' | 'spec' }
  >();
  private readonly notedFallbackStacks = new Map<string, string[]>();
  private retryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryFlushAttempt = 0;
  private disposed = false;
  private replyFileRecoveryKick?: () => void;

  constructor(host: IMHost, options: FeishuIMOptions = {}) {
    super('feishu', host);
    this.replyFormatOption = options.replyFormat ?? (() => 'card');
    this.scope = createFeishuScope({
      host,
      log: this.log,
      secretKeyPrefix: options.secretKeyPrefix ?? '',
      ipc: options.ipc !== false,
      ...(options.guests !== undefined ? { guests: options.guests } : {}),
      shouldAnnounceLifecycle: options.shouldAnnounceLifecycle,
      redactRestErrors: options.redactRestErrors,
    });
    if (!this.scope.secretKeyPrefix && this.scope.ipc) registerDefaultScope(this.scope);
    for (const name of Object.getOwnPropertyNames(FeishuIM.prototype)) {
      if (name === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(FeishuIM.prototype, name);
      const method = descriptor?.value;
      if (typeof method !== 'function') continue;
      Object.defineProperty(this, name, {
        configurable: true,
        writable: true,
        value: (...args: unknown[]) => runInScope(this.scope, () => method.apply(this, args)),
      });
    }
    const onImStatus = (status: IMStatus) => {
      if (status.kind !== 'connected') return;
      this.resetConnectedFlushRetry();
      void this.flushDeferredOpenerConsumes();
    };
    this.scope.events.on('imStatus', onImStatus);
    this.offImStatus = () => this.scope.events.off('imStatus', onImStatus);
  }

  private openerConsumeKey(userId: string, kind: 'markdown' | 'spec'): string {
    return `${kind}:${userId}`;
  }

  private notePendingFallback(
    userId: string,
    kind: 'markdown' | 'spec',
    openerId: string,
    rememberForCaller = false,
  ): void {
    this.pendingFallbackOpenerIds.set(openerId, { userId, kind });
    if (!rememberForCaller) return;
    const key = this.openerConsumeKey(userId, kind);
    const stack = this.notedFallbackStacks.get(key) ?? [];
    stack.push(openerId);
    this.notedFallbackStacks.set(key, stack);
  }

  takeNotedFallbackOpenerId(userId: string, kind: 'markdown' | 'spec'): string | undefined {
    const key = this.openerConsumeKey(userId, kind);
    const stack = this.notedFallbackStacks.get(key);
    const openerId = stack?.pop();
    if (stack && stack.length === 0) this.notedFallbackStacks.delete(key);
    return openerId;
  }

  private claimFallbackOpenerId(
    userId: string,
    kind: 'markdown' | 'spec',
    fallbackOpenerId: string | undefined,
  ): string | undefined {
    if (!fallbackOpenerId) return undefined;
    const meta = this.pendingFallbackOpenerIds.get(fallbackOpenerId);
    if (!meta || meta.userId !== userId || meta.kind !== kind) return undefined;
    this.pendingFallbackOpenerIds.delete(fallbackOpenerId);
    return fallbackOpenerId;
  }

  private rememberCompletedOpenerConsume(openerId: string, messageId: string): void {
    this.completedOpenerConsumes.set(openerId, { messageId });
    const prev = this.completedOpenerConsumeTimers.get(openerId);
    if (prev) clearTimeout(prev);
    this.completedOpenerConsumeTimers.set(
      openerId,
      setTimeout(() => {
        this.completedOpenerConsumeTimers.delete(openerId);
        this.completedOpenerConsumes.delete(openerId);
      }, 0),
    );
  }

  private takeCompletedOpenerConsume(openerId: string): { messageId: string } | undefined {
    const receipt = this.completedOpenerConsumes.get(openerId);
    if (!receipt) return undefined;
    this.completedOpenerConsumes.delete(openerId);
    const timer = this.completedOpenerConsumeTimers.get(openerId);
    if (timer) {
      clearTimeout(timer);
      this.completedOpenerConsumeTimers.delete(openerId);
    }
    return receipt;
  }

  private resetConnectedFlushRetry(): void {
    if (this.retryFlushTimer) {
      clearTimeout(this.retryFlushTimer);
      this.retryFlushTimer = null;
    }
    this.retryFlushAttempt = 0;
  }

  private scheduleConnectedFlushRetry(): void {
    if (this.disposed || this.retryFlushTimer) return;
    const delay = CONNECTED_FLUSH_RETRY_DELAYS_MS[this.retryFlushAttempt];
    if (delay === undefined) {
      this.log.warn(
        'flushDeferredOpenerConsumes: retry budget exhausted — waiting for next connected',
      );
      return;
    }
    this.retryFlushTimer = setTimeout(() => {
      this.retryFlushTimer = null;
      if (this.disposed || !outbound.getBoundClient()) return;
      this.retryFlushAttempt += 1;
      void this.flushDeferredOpenerConsumes();
    }, delay);
  }

  private flushDeferredOpenerConsumes(): Promise<void> {
    const batch = this.claimFlushBatch();
    this.flushChain = this.flushChain.then(
      () => this.processFlushBatch(batch),
      () => this.processFlushBatch(batch),
    );
    return this.flushChain;
  }

  private claimFlushBatch(): {
    pinnedClient: NonNullable<ReturnType<typeof outbound.getBoundClient>>;
    epoch: number;
    evicted: string[];
    items: Array<{
      entry: ReturnType<typeof outbound.drainDeferredOpenerConsumes>[number];
      openerId: string;
      resolveFlush: (result: { messageId: string } | null) => void;
    }>;
  } | null {
    const pinnedClient = outbound.getBoundClient();
    if (!pinnedClient) return null;
    const pending = outbound.drainDeferredOpenerConsumes();
    const evicted = outbound.drainEvictedOpeners();
    if (pending.length === 0 && evicted.length === 0) return null;
    const items = pending.map((entry) => {
      let resolveFlush!: (result: { messageId: string } | null) => void;
      const flushPromise = new Promise<{ messageId: string } | null>((resolve) => {
        resolveFlush = resolve;
      });
      this.flushingOpenerConsumes.set(entry.openerId, flushPromise);
      return { entry, openerId: entry.openerId, resolveFlush };
    });
    return { pinnedClient, epoch: outbound.getAccountEpoch(), evicted, items };
  }

  private async processFlushBatch(
    batch: ReturnType<FeishuIM['claimFlushBatch']>,
  ): Promise<void> {
    if (!batch) return;
    const { pinnedClient, epoch, evicted, items } = batch;
    let requeued = false;
    for (const evictedId of evicted) {
      try {
        await outbound.recallOwnMessageWith(pinnedClient, evictedId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`flushDeferredOpenerConsumes evicted-opener recall failed: ${msg}`);
      }
    }
    for (const { entry, openerId, resolveFlush } of items) {
      if (outbound.getAccountEpoch() !== epoch) {
        this.log.info('flushDeferredOpenerConsumes: account changed — dropping remaining entries');
        resolveFlush(null);
        this.flushingOpenerConsumes.delete(openerId);
        this.completedOpenerConsumes.delete(openerId);
        continue;
      }
      try {
        if ('markdown' in entry) {
          await streamingText.patchMarkdown(openerId, entry.markdown);
          if (!entry.markdown.trim()) {
            if (outbound.getAccountEpoch() === epoch) outbound.rearmAnchorToTrigger(entry.userId, entry.openerId);
            resolveFlush(null);
            continue;
          }
        } else {
          await outbound.updateInteractive(openerId, entry.spec);
          outbound.registerCardLane(entry.userId, openerId);
        }
        this.rememberCompletedOpenerConsume(openerId, openerId);
        resolveFlush({ messageId: openerId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`flushDeferredOpenerConsumes failed: ${msg}`);
        if (outbound.getAccountEpoch() !== epoch) {
          this.log.info('flushDeferredOpenerConsumes: account changed — dropping entry');
          resolveFlush(null);
          continue;
        }
        const recalled = await outbound.recallOwnMessageWith(pinnedClient, openerId);
        if (outbound.getAccountEpoch() !== epoch) {
          this.log.info('flushDeferredOpenerConsumes: account changed during recall — dropping entry');
          resolveFlush(null);
          continue;
        }
        if (!recalled) {
          this.log.warn('flushDeferredOpenerConsumes: recall failed — re-deferred');
          outbound.deferOpenerConsume(entry);
          this.notePendingFallback(
            entry.userId,
            'markdown' in entry ? 'markdown' : 'spec',
            entry.openerId,
          );
          requeued = true;
          resolveFlush(null);
          continue;
        }
        outbound.rearmAnchorToTrigger(entry.userId, entry.openerId);
        if ('markdown' in entry && !entry.markdown.trim()) {
          resolveFlush(null);
          continue;
        }
        try {
          const sent =
            'markdown' in entry
              ? await outbound.sendInteractive(entry.userId, {
                  body: entry.markdown,
                  buttons: [],
                })
              : await outbound.sendInteractive(entry.userId, entry.spec);
          this.rememberCompletedOpenerConsume(openerId, sent.messageId);
          resolveFlush(sent);
        } catch (sendErr) {
          const sendMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
          if (outbound.getAccountEpoch() === epoch) {
            this.log.warn(`flushDeferredOpenerConsumes fallback send failed (re-deferred): ${sendMsg}`);
            outbound.deferOpenerConsume(entry);
            this.notePendingFallback(
              entry.userId,
              'markdown' in entry ? 'markdown' : 'spec',
              entry.openerId,
            );
            requeued = true;
          } else {
            this.log.info('flushDeferredOpenerConsumes: credentials cleared — dropping entry');
          }
          resolveFlush(null);
        }
      } finally {
        this.flushingOpenerConsumes.delete(openerId);
      }
    }
    if (requeued) this.scheduleConnectedFlushRetry();
    else this.retryFlushAttempt = 0;
  }

  async init(): Promise<void> {
    this.log.info('init starting');
    const announceEnabled = storage.readLifecycleAnnouncement();
    wsClient.setLifecycleAnnouncement(announceEnabled);
    ownerGuard.loadFromDisk();
    const owner = ownerGuard.firstAllowed();
    this.log.info(
      `init: owner=${owner ? `...${owner.slice(-8)}` : '<none, will TOFU on first message>'}`,
    );
    const creds = storage.readCredentials();
    if (!creds) {
      this.log.info('no saved credentials, stay idle');
      return;
    }
    this.log.info(`auto-connecting with appId=${creds.appId}`);
    try {
      const verdict = await wsClient.start(creds);
      this.log.info(`init verdict: ${verdict}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error(`init threw: ${msg}`);
    }
  }

  async pause(): Promise<void> {
    await wsClient.stop({ announceOffline: false, reason: 'host-pause' });
  }

  async dispose(): Promise<void> {
    this.log.info('dispose');
    this.disposed = true;
    this.resetConnectedFlushRetry();
    for (const timer of this.completedOpenerConsumeTimers.values()) clearTimeout(timer);
    this.completedOpenerConsumeTimers.clear();
    this.completedOpenerConsumes.clear();
    this.pendingFallbackOpenerIds.clear();
    this.notedFallbackStacks.clear();
    this.offImStatus();
    cancelAppRegistration();
    await this.flushChain.catch(() => undefined);
    await wsClient.stop({
      offlineTimeoutMs: wsClient.QUIT_OFFLINE_ANNOUNCE_TIMEOUT_MS,
      reason: 'transport-dispose',
      discardPendingTopicLeases: true,
    });
  }

  registerIpc(): void {
    registerFeishuIpc();
  }

  reconnect(assertWritable?: () => void): Promise<{ verdict: 'connected' | 'conflict' | 'error' }> {
    return reconnectSavedCredentials(assertWritable);
  }

  saveCredentials(creds: {
    appId: string;
    appSecret: string;
    service: 'feishu' | 'lark';
    ownerOpenId?: string;
  }, assertWritable?: () => void): Promise<{ verdict: 'connected' | 'conflict' | 'error' | 'pending' }> {
    return saveAndConnect(
      creds.appId,
      creds.appSecret,
      creds.service,
      { replacementOwnerOpenId: creds.ownerOpenId, assertWritable },
    );
  }

  clearCredentials(assertWritable?: () => void): Promise<void> {
    return clearAndDisconnect(assertWritable);
  }

  onMessage(handler: (e: IMMessageEvent) => void): () => void {
    feishuEvents.on('message', handler);
    return () => feishuEvents.off('message', handler);
  }

  onTaskCardAction(handler: (event: import('./taskCardAction.js').FeishuTaskCardAction) => void): () => void {
    const bus = this.scope.events;
    bus.on('taskCard', handler);
    return () => { bus.off('taskCard', handler); };
  }

  onCardAction(handler: (e: IMCardActionEvent) => void): () => void {
    feishuEvents.on('cardAction', handler);
    return () => feishuEvents.off('cardAction', handler);
  }

  onStatusChange(handler: (s: IMStatus) => void): () => void {
    feishuEvents.on('imStatus', handler);
    return () => feishuEvents.off('imStatus', handler);
  }

  onSettingsStateChange(handler: () => void): () => void {
    const bus = this.scope.events;
    bus.on('status', handler);
    return () => { bus.off('status', handler); };
  }

  sendNotification(userId: string, markdown: string): Promise<{ messageId: string; chatId?: string }> {
    return outbound.sendNotification(userId, markdown);
  }

  async sendText(
    userId: string,
    text: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string },
  ): Promise<{ messageId: string }> {
    if (this.usesPlainTextReplies()) {
      return this.sendWithDeferredOpenerConsume(
        userId,
        'markdown',
        () => this.sendPlainText(userId, text, opts),
        opts?.fallbackOpenerId,
      );
    }
    return this.sendWithDeferredOpenerConsume(
      userId,
      'markdown',
      () => outbound.sendText(userId, text, opts),
      opts?.fallbackOpenerId,
    );
  }

  /** 当前回答形态是否为纯文本(每轮现读, 缺省 card)。 */
  private usesPlainTextReplies(): boolean {
    return this.replyFormatOption() === 'text';
  }

  /**
   * 纯文本终稿 IO: 正文按飞书单条上限切片顺序发出, 附件单独成条。
   * 图片仍然走飞书的图片消息快路径(与卡片模式同一套解析), 只是不再内联进卡片。
   */
  private plainTextDeps(
    userId: string,
    opts?: { threadTs?: string },
  ): textReply.PlainTextReplyDeps {
    return {
      sendText: (chunk) => outbound.sendText(userId, chunk, opts),
      sendAttachment: async (absPath, displayName) => {
        const result = await outbound.sendFile(userId, absPath, displayName, opts);
        if (!result.ok) {
          this.log.warn(
            `plain-text reply attachment failed (${result.reason ?? 'unknown'}): ${absPath}`,
          );
        }
        return result.ok;
      },
      resolveImageUrl: (url) => {
        try {
          const resolved = this.host.media?.resolveMediaUrl(url);
          if (resolved) return resolved;
          return resolveFeishuMediaUrl(url, this.host.paths.feishuMediaDir).absPath;
        } catch (err) {
          this.log.warn(
            `plain-text reply: resolve managed image failed for ${url}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        }
      },
      log: { warn: (message) => this.log.warn(message) },
    };
  }

  /** 把一段文本按上限切片, 作为纯文本消息逐条发出; 空文本不发消息。 */
  private async sendPlainText(
    userId: string,
    text: string,
    opts?: { threadTs?: string },
  ): Promise<{ messageId: string }> {
    return textReply.deliverPlainTextFinal(this.plainTextDeps(userId, opts), text);
  }

  async sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string },
  ): Promise<{ messageId: string }> {
    // 纯文本模式: 提示语、自动任务播报也走 text, 整轮不出现任何「消息卡」。
    if (this.usesPlainTextReplies()) {
      return this.sendWithDeferredOpenerConsume(
        userId,
        'markdown',
        () => this.sendPlainText(userId, markdown, opts),
        opts?.fallbackOpenerId,
      );
    }
    return this.sendWithDeferredOpenerConsume(
      userId,
      'markdown',
      () => outbound.sendInteractive(userId, { body: markdown, buttons: [] }, opts),
      opts?.fallbackOpenerId,
    );
  }

  sendProactiveText(
    userId: string,
    text: string,
    opts: outbound.FeishuProactiveTextOptions,
  ): Promise<{ messageId: string }> {
    return outbound.sendProactiveText(userId, text, opts);
  }

  startStreamingText(
    userId: string,
    initial?: string,
    opts?: { threadTs?: string },
  ): Promise<StreamingTextHandle> {
    if (this.usesPlainTextReplies()) return this.startPlainTextReply(userId, opts);
    return streamingText.start(userId, initial, opts);
  }

  /**
   * 纯文本模式的「流式」handle: 中间帧(逐字增量、工具进度、过程记录)只留在
   * 内存里, 收口时整段发出。这样编排层不需要区分两种渠道形态, 聊天里也不会
   * 出现卡片或「过程记录」。
   *
   * 群主流 @ 开话题时先发了一张「思考中」开场白卡(不是本轮回答的一部分):
   * 认领后撤回, 让话题里只剩文字答案; 撤回失败只告警, 不阻断回答。
   */
  private async startPlainTextReply(
    userId: string,
    opts?: { threadTs?: string },
  ): Promise<StreamingTextHandle> {
    const claimed = opts?.threadTs ? null : outbound.claimPatchableOpener(userId);
    if (claimed) {
      try {
        const recalled = await outbound.recallOwnMessage(claimed);
        if (recalled) outbound.rearmAnchorToTrigger(userId, claimed);
        else this.log.warn('plain-text reply: thinking opener recall failed');
      } catch (err) {
        this.log.warn(
          `plain-text reply: thinking opener recall failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const deps = this.plainTextDeps(userId, opts);
    return textReply.createPlainTextReplyHandle({
      messageId: claimed ?? '',
      deliver: async (text, extraAbsPaths) => {
        await textReply.deliverPlainTextFinal(deps, text, extraAbsPaths);
      },
      bind: (fn) => bindScope(this.scope, fn),
    });
  }

  patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    return streamingText.patchMarkdown(messageId, markdown);
  }

  async consumePendingOpenerCard(userId: string, markdown: string): Promise<boolean> {
    // 纯文本模式不把开场白卡就地改成回答: 认领后撤回它, 回答照常走
    // sendMarkdownText(此时是纯文本), 话题里不会留下一张没内容的卡。
    if (this.usesPlainTextReplies()) {
      const openerId = outbound.claimPatchableOpener(userId);
      if (openerId) {
        try {
          const recalled = await outbound.recallOwnMessage(openerId);
          if (recalled) outbound.rearmAnchorToTrigger(userId, openerId);
          else this.log.warn('plain-text reply: thinking opener recall failed');
        } catch (err) {
          this.log.warn(
            `plain-text reply: thinking opener recall failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return false;
    }
    const reservedOpenerId = outbound.claimPatchableOpener(userId);
    if (!outbound.getBoundClient()) {
      if (reservedOpenerId) {
        outbound.deferOpenerConsume({ userId, openerId: reservedOpenerId, markdown });
        this.notePendingFallback(userId, 'markdown', reservedOpenerId, true);
      }
      return false;
    }
    const openerId = reservedOpenerId;
    if (!openerId) return false;
    const triggeringClient = outbound.getBoundClient();
    const epoch = outbound.getAccountEpoch();
    try {
      await streamingText.patchMarkdown(openerId, markdown);
      if (!markdown.trim() && outbound.getAccountEpoch() === epoch) {
        outbound.rearmAnchorToTrigger(userId, openerId);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`consumePendingOpenerCard patch failed: ${msg}`);
      return this.recoverFailedOpenerConsume(userId, openerId, epoch, triggeringClient, {
        markdown,
      });
    }
  }

  async consumePendingOpenerAsCard(userId: string, spec: InteractiveCardSpec): Promise<boolean> {
    const reservedOpenerId = outbound.claimPatchableOpener(userId);
    if (!outbound.getBoundClient()) {
      if (reservedOpenerId) {
        outbound.deferOpenerConsume({ userId, openerId: reservedOpenerId, spec });
        this.notePendingFallback(userId, 'spec', reservedOpenerId, true);
      }
      return false;
    }
    const openerId = reservedOpenerId;
    if (!openerId) return false;
    const triggeringClient = outbound.getBoundClient();
    const epoch = outbound.getAccountEpoch();
    try {
      await outbound.updateInteractive(openerId, spec);
      outbound.registerCardLane(userId, openerId);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`consumePendingOpenerAsCard replace failed: ${msg}`);
      return this.recoverFailedOpenerConsume(userId, openerId, epoch, triggeringClient, {
        spec,
      });
    }
  }

  private async recoverFailedOpenerConsume(
    userId: string,
    openerId: string,
    epoch: number,
    triggeringClient: ReturnType<typeof outbound.getBoundClient>,
    payload: { markdown: string } | { spec: InteractiveCardSpec },
  ): Promise<boolean> {
    if (outbound.getAccountEpoch() !== epoch) {
      this.log.info('consumePendingOpener: account changed — dropping turn');
      if (triggeringClient) {
        const recalled = await outbound.recallOwnMessageWith(triggeringClient, openerId);
        if (!recalled) {
          this.log.warn('consumePendingOpener: recall failed after account change — dropping turn');
        }
      }
      return true;
    }
    if (!outbound.getBoundClient()) {
      this.log.warn('consumePendingOpener: reconnect window — re-deferred');
      outbound.deferOpenerConsume({ userId, openerId, ...payload });
      this.notePendingFallback(
        userId,
        'markdown' in payload ? 'markdown' : 'spec',
        openerId,
        true,
      );
      return false;
    }
    if (triggeringClient) {
      const recalled = await outbound.recallOwnMessageWith(triggeringClient, openerId);
      if (outbound.getAccountEpoch() !== epoch) {
        this.log.info('consumePendingOpener: account changed during recall — dropping turn');
        return true;
      }
      if (!recalled) {
        this.log.warn('consumePendingOpener: recall failed — re-deferred');
        outbound.deferOpenerConsume({ userId, openerId, ...payload });
        this.notePendingFallback(
          userId,
          'markdown' in payload ? 'markdown' : 'spec',
          openerId,
          true,
        );
        this.scheduleConnectedFlushRetry();
        return false;
      }
    } else if (outbound.getAccountEpoch() !== epoch) {
      this.log.info('consumePendingOpener: account changed during recall — dropping turn');
      return true;
    }
    outbound.rearmAnchorToTrigger(userId, openerId);
    return false;
  }

  getPendingOpenerTrigger(userId: string): string | undefined {
    return outbound.getOpenerTrigger(userId);
  }

  routesOwnerDmCard(userId: string): boolean {
    return outbound.routesOwnerDmCard(userId);
  }

  async sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: {
      threadTs?: string;
      questionRespondentId?: string;
      fallbackOpenerId?: string;
      deliverToOwnerDm?: boolean;
      ownerDmNote?: string;
    },
  ): Promise<{ messageId: string }> {
    const epoch = outbound.getAccountEpoch();
    const result = await this.sendWithDeferredOpenerConsume(
      userId,
      'spec',
      () => outbound.sendInteractive(userId, spec, opts),
      opts?.fallbackOpenerId,
    );
    if (opts?.questionRespondentId && epoch === outbound.getAccountEpoch()) outbound.registerQuestion(result.messageId, opts.questionRespondentId);
    return result;
  }

  private async sendWithDeferredOpenerConsume(
    userId: string,
    kind: 'markdown' | 'spec',
    send: () => Promise<{ messageId: string }>,
    requestedFallbackOpenerId?: string,
  ): Promise<{ messageId: string }> {
    const epoch = outbound.getAccountEpoch();
    const clientAtTake = outbound.getBoundClient();
    const fallbackOpenerId = this.claimFallbackOpenerId(userId, kind, requestedFallbackOpenerId);
    if (fallbackOpenerId) {
      const flushing = this.flushingOpenerConsumes.get(fallbackOpenerId);
      if (flushing) {
        const flushed = await flushing;
        this.takeCompletedOpenerConsume(fallbackOpenerId);
        if (flushed) return flushed;
        if (outbound.getAccountEpoch() !== epoch) {
          this.log.info(
            'sendWithDeferredOpenerConsume: account changed while waiting for flush — dropping turn',
          );
          throw new Error('account changed while waiting for opener flush');
        }
      } else {
        const completed = this.takeCompletedOpenerConsume(fallbackOpenerId);
        if (completed) return completed;
      }
    }
    const entry = fallbackOpenerId
      ? outbound.takeDeferredOpenerConsumeById(fallbackOpenerId)
      : undefined;
    if (entry) {
      if (entry.epoch !== epoch) {
        this.log.info('sendWithDeferredOpenerConsume: stale-account entry dropped');
        return send();
      }
      try {
        if ('markdown' in entry) {
          await streamingText.patchMarkdown(entry.openerId, entry.markdown);
          if (!entry.markdown.trim() && outbound.getAccountEpoch() === epoch) {
            outbound.rearmAnchorToTrigger(userId, entry.openerId);
          }
        } else {
          await outbound.updateInteractive(entry.openerId, entry.spec);
          outbound.registerCardLane(userId, entry.openerId);
        }
        return { messageId: entry.openerId };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (outbound.getAccountEpoch() !== epoch) {
          this.log.info('sendWithDeferredOpenerConsume: account changed mid-patch — dropping entry');
          throw err;
        }
        if (!outbound.getBoundClient()) {
          this.log.warn(`sendWithDeferredOpenerConsume patch failed in reconnect window (re-deferred): ${msg}`);
          outbound.deferOpenerConsume(entry);
          this.notePendingFallback(userId, kind, entry.openerId);
          throw err;
        }
        this.log.warn(`sendWithDeferredOpenerConsume patch failed (recalling reserved opener): ${msg}`);
        const recalled = await outbound.recallOwnMessageWith(
          clientAtTake ?? outbound.getBoundClient()!,
          entry.openerId,
        );
        if (outbound.getAccountEpoch() !== epoch) {
          this.log.info('sendWithDeferredOpenerConsume: account changed during recall — dropping entry');
          throw err;
        }
        if (!recalled) {
          this.log.warn('sendWithDeferredOpenerConsume: recall failed — keeping opener for retry');
          throw err;
        }
        outbound.rearmAnchorToTrigger(userId, entry.openerId);
      }
    }
    const sendClient = outbound.getBoundClient();
    try {
      return await send();
    } catch (sendErr) {
      if (entry && outbound.getAccountEpoch() === epoch) {
        this.log.warn(
          outbound.getBoundClient() !== sendClient
            ? 'sendWithDeferredOpenerConsume final send failed across reconnect (re-deferred)'
            : 'sendWithDeferredOpenerConsume final send failed (re-deferred for flush retry)',
        );
        outbound.deferOpenerConsume(entry);
        this.notePendingFallback(userId, kind, entry.openerId);
        this.scheduleConnectedFlushRetry();
      }
      throw sendErr;
    }
  }

  updateInteractiveCard(messageId: string, spec: InteractiveCardSpec, opts?: { questionRespondentId?: string; questionClosed?: boolean }): Promise<void> {
    if (opts?.questionRespondentId && !outbound.canAnswerQuestion(messageId, opts.questionRespondentId)) return Promise.reject(new Error('stale question'));
    if (opts?.questionClosed) outbound.closeQuestion(messageId);
    return outbound.updateInteractive(messageId, spec);
  }

  startReplyFileRecovery(authorize: (payload: FileDeliveryPayload) => Promise<boolean>): () => void {
    const retry = new ConnectionRetry({ baseMs: 2_000, maxMs: 30_000 });
    let stopped = false;
    let running = false;
    let requested = false;
    let attempts = 0;
    const drain = async () => {
      if (stopped || running || this.getStatus().kind !== 'connected') return;
      running = true;
      requested = false;
      try {
        const pending = await outbound.recoverReplyFiles(async payload => !stopped &&
          this.getStatus().kind === 'connected' && await authorize(payload));
        if (pending && !stopped && ++attempts < 5) retry.schedule(() => { void drain(); });
      } catch { this.log.warn('Feishu attachment recovery blocked; pending receipts retained'); }
      finally {
        running = false;
        if (requested && !stopped) retry.schedule(() => { void drain(); });
      }
    };
    const kick = () => {
      requested = true;
      attempts = 0;
      if (!running) retry.schedule(() => { void drain(); });
    };
    this.replyFileRecoveryKick = kick;
    const unsubscribe = this.onStatusChange(status => {
      retry.reset();
      if (status.kind === 'connected') kick();
    });
    kick();
    return () => { stopped = true; retry.reset(); unsubscribe(); if (this.replyFileRecoveryKick === kick) this.replyFileRecoveryKick = undefined; };
  }

  sendReplyFile(userId: string, absPath: string, root: string, deliveryNamespace: string, displayName: string | undefined, isActive: () => boolean, expectedCanonicalRoot?: string): Promise<import('./fileDeliveryLedger.js').FileDeliveryReceipt> {
    const result = outbound.sendReplyFile(userId, absPath, root, deliveryNamespace, displayName, isActive, expectedCanonicalRoot);
    void result.then(receipt => { if (!receipt.ok) this.replyFileRecoveryKick?.(); }, () => undefined);
    return result;
  }

  sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: Parameters<typeof outbound.sendFile>[3],
  ): Promise<SendFileResult> {
    return outbound.sendFile(userId, absPath, displayName, opts);
  }

  fetchChatHistoryPage(args: Parameters<typeof outbound.fetchChatHistoryPage>[0]): Promise<outbound.ChatHistoryPage> {
    return outbound.fetchChatHistoryPage(args);
  }

  getChatName(chatId: string): Promise<string | null> {
    return outbound.getChatName(chatId);
  }

  async downloadMessageAttachments(
    messageId: string,
    refs: AttachmentRef[],
  ): Promise<DownloadResult> {
    const c = outbound.getBoundClient();
    if (!c) {
      return {
        attachments: [],
        unsupported: refs.map((ref) => ({
          type: 'no_client',
          label: `${ref.kind === 'file' ? ref.fileName : '图片'} 下载失败：客户端未就绪`,
        })),
      };
    }
    return downloadAttachments(c, messageId, refs, { history: true });
  }

  reactToMessage(messageId: string, emojiType: string): Promise<string | null> {
    return outbound.addReaction(messageId, processingReaction(emojiType));
  }

  removeMessageReaction(messageId: string, reactionId: string): Promise<void> {
    return outbound.removeReaction(messageId, reactionId);
  }

  callApi(args: {
    method: outbound.FeishuApiMethod;
    path: string;
    params?: Record<string, unknown>;
    data?: unknown;
  }): Promise<Record<string, unknown>> {
    return outbound.callApi(args);
  }

  getChatInfo(chatId: string): Promise<Record<string, unknown>> {
    return outbound.getChatInfo(chatId);
  }

  listChatMembers(
    chatId: string,
    opts?: { pageToken?: string; pageSize?: number },
  ): Promise<outbound.FeishuChatMembersPage> {
    return outbound.listChatMembers(chatId, opts);
  }

  getMessage(messageId: string): Promise<Record<string, unknown> | null> {
    return outbound.getMessage(messageId);
  }

  async readHistoryImages(messageId: string, chatId: string, threadId: string) {
    const epoch = outbound.getAccountEpoch();
    const message = await outbound.getMessage(messageId);
    if (epoch !== outbound.getAccountEpoch()) throw new Error('HISTORY_CONNECTION_CHANGED');
    if (
      !message ||
      message.deleted === true ||
      message.chat_id !== chatId ||
      (message.thread_id ?? '') !== threadId
    )
      return [];
    const body = message.body as { content?: unknown } | undefined;
    if (typeof message.msg_type !== 'string' || typeof body?.content !== 'string') return [];
    const refs = parseIncoming(message.msg_type, body.content)
      .attachments.filter(
        (ref) =>
          ref.kind === 'image' ||
          (ref.kind === 'file' && /\.(png|jpe?g|gif|webp)$/i.test(ref.fileName)),
      )
      .slice(0, 4);
    const result = await this.downloadMessageAttachments(messageId, refs);
    if (epoch !== outbound.getAccountEpoch()) throw new Error('HISTORY_CONNECTION_CHANGED');
    return result.attachments;
  }

  pinMessage(messageId: string): Promise<void> {
    return outbound.pinMessage(messageId);
  }

  unpinMessage(messageId: string): Promise<void> {
    return outbound.unpinMessage(messageId);
  }

  addReactionStrict(messageId: string, emojiType: string): Promise<string> {
    return outbound.addReactionStrict(messageId, emojiType);
  }

  recallMessage(messageId: string): Promise<void> {
    return outbound.recallMessage(messageId);
  }

  replyText(replyToMessageId: string, text: string): Promise<{ messageId: string }> {
    return outbound.replyText(replyToMessageId, text);
  }

  replyMarkdownText(replyToMessageId: string, markdown: string): Promise<{ messageId: string }> {
    return outbound.replyMarkdownText(replyToMessageId, markdown);
  }

  cardBindingGeneration(create = false): string | null {
    return storage.cardBindingGeneration(create);
  }

  getBotAppId(): string | null {
    return wsClient.getCurrentBotAppId();
  }

  setLifecycleAnnouncement(enabled: boolean): void {
    storage.writeLifecycleAnnouncement(enabled);
    wsClient.setLifecycleAnnouncement(enabled);
  }

  getStatus(): IMStatus {
    const s = wsClient.getCurrentStatus();
    const appId = wsClient.getCurrentBotAppId();
    if (s === 'idle') return { kind: 'idle' };
    if (s === 'testing' || s === 'reconnecting') return { kind: 'connecting' };
    if (s === 'connected') return { kind: 'connected', appId: appId ?? '' };
    if (s === 'conflict') return { kind: 'conflict', appId: appId ?? '' };
    return { kind: 'error', reason: 'unknown' };
  }

  getOwnerOpenId(): string | null {
    return ownerGuard.firstAllowed();
  }

  getService(): 'feishu' | 'lark' {
    return storage.readCredentials()?.service ?? 'feishu';
  }
}

export function createFeishuIM(host: IMHost, options?: FeishuIMOptions): FeishuIM {
  return new FeishuIM(host, options);
}
