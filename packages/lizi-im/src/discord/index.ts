import fs from 'node:fs';
import path from 'node:path';

import { DISCORD_CREATE_MESSAGE_MAX_BYTES } from '../outboundLimits.js';
import { BaseIM } from '../BaseIM.js';
import { ConnectionRetry } from '../connectionRetry.js';
import { processingReaction } from '../processingReactions.js';
import type { ChannelIM } from '../channelIM.js';
import type {
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from '../types.js';
import {
  createDiscordGateway,
  mapDiscordLoginErrorToStatus,
  type DiscordGateway,
  type DiscordGatewayEvents,
  type DiscordGatewayOptions,
} from './gateway.js';
import { isBotMentioned, normalizeInboundMessage, stripBotMention } from './inbound.js';
import type { GuildMessageLike, MessageLike } from './inbound.js';
import {
  decodeDiscordLaneUserId,
  discordLaneOfChannel,
  discordLaneTargetChannelId,
  encodeDiscordLaneUserId,
  EMPTY_DISCORD_CHANNEL_ACCESS,
  isDiscordLaneEnabled,
  isDiscordLaneAdmitted,
  normalizeDiscordChannelAccess,
} from './lane.js';
import type { DiscordChannelAccessConfig, DiscordChannelAccessStore, DiscordLane } from './lane.js';
import { listBotGuilds } from './guildDirectory.js';
import type { DirectoryClientLike, DiscordGuildInfo } from './guildDirectory.js';
import { chunkDiscordFinalText, chunkDiscordText } from './chunk.js';
import { decodeMessageId, encodeMessageId } from './codec.js';
import { markdownToDiscord } from './markdown.js';
import { createDmResolver, sendChunked } from './outbound.js';
import type { ClientLike, DMChannelLike, SentMessageLike } from './outbound.js';
import {
  DISCORD_CARD_PAGE_BUTTON_ID,
  buildCardMessage,
  completeCommandFile,
  parseInteraction,
} from './components.js';
import type { ButtonInteractionLike } from './components.js';
import { startStreaming } from './streamingText.js';
import { createDiscordOperations, DiscordOperationError, type DiscordHistoryMessage } from './operations.js';
import { DiscordFinalTextOutbox, type DiscordFinalTextStorage } from './finalTextOutbox.js';
import { tt } from '../transportText.js';

const TOKEN_SECRET_KEY = 'discord-bot-token';
const OWNER_USER_ID_SECRET_KEY = 'discord-owner-user-id';
const RUNTIME_ACTIVE_SECRET_KEY = 'discord-bot-runtime-active';
const LIFECYCLE_ANNOUNCEMENT_SECRET_KEY = 'discord-bot-lifecycle-announcement';
const DISCORD_UPLOAD_BATCH_BYTES = DISCORD_CREATE_MESSAGE_MAX_BYTES - 1024 * 1024;
const DISCORD_MAX_FILES_PER_MESSAGE = 10;
const DISCORD_ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;
const RUNTIME_OFFLINE_NOTICE_TIMEOUT_MS = 4_500;
const RUNTIME_ONLINE_NOTICE_WAIT_TIMEOUT_MS = 1_000;
const RUNTIME_NOTICE_SHUTDOWN_BUDGET_MS = 5_500;
const OWNER_NOTICE_TIMEOUT_MS = 4_500;
const defaultExpiredCardNotice = (): string =>
  tt('imBot.text.transport.common.cardExpired', '卡片已过期');
const secretWriteFailedReason = (): string =>
  tt('imBot.text.transport.common.secretWriteFailed', '无法安全保存凭证(系统安全存储不可用)');
const DEFAULT_OWNER_NOTICES = {
  linked: '✅ All linked. Just send a message when you are ready.',
  disconnected: '🔌 Unlinked. Link again whenever you need me.',
  online: '🟢 I am online on this computer. Send a message whenever you are ready.',
  offline: '🔴 I am going offline because the desktop app is closing. Reopen it to chat again.',
  offlineNotice: '🔔 I was offline for a while, so messages sent during that time may have been missed.',
} as const;

type MessageHandler = (e: IMMessageEvent) => void;
type CardActionHandler = (e: IMCardActionEvent) => void;
type StatusHandler = (s: IMStatus) => void;
type OwnerNoticePhase = keyof typeof DEFAULT_OWNER_NOTICES;
type OwnerNoticeGuard = () => boolean;
interface AcceptedContext {
  appId: string;
  configVersion: number;
  ownerUserId: string;
}

interface DiscordFilePayload {
  attachment: string;
  name: string;
}

class DiscordOutputInvalidatedError extends Error {
  readonly code = 'IM_OUTPUT_INVALIDATED';
}

export interface DiscordIMOptions {
  finalTextStorage?: () => DiscordFinalTextStorage;
  secretKeyPrefix?: string;
  ipc?: boolean;
  resolveImageUrl?: (url: string) => string;
  gatewayFactory?: (ev: DiscordGatewayEvents) => DiscordGateway;
  gatewayOptions?: DiscordGatewayOptions;
  requestAttachment?(url: string, signal: AbortSignal): Promise<{ response: Response; release(): Promise<void> }>;
  expiredCardNotice?: string | (() => string);
  ownerNoticeText?: Partial<Record<OwnerNoticePhase, string>> | ((phase: OwnerNoticePhase) => string);
  lifecycleAnnouncementDefault?: boolean;
  automaticLifecycleNotices?: boolean;
  channelAccess?: DiscordChannelAccessStore;
  ownerOnlyCardNotice?: string | (() => string);
  admitMember?: (lane: DiscordLane) => boolean;
}

interface FetchedMessage {
  react(emoji: string): Promise<unknown>;
  edit(payload: unknown): Promise<unknown>;
  delete(): Promise<unknown>;
  reactions: {
    resolve(token: string): { users: { remove(userId: string | undefined): Promise<unknown> } } | null;
  };
}

const MESSAGE_CACHE_CAPACITY = 256;
const DEFAULT_OWNER_ONLY_CARD_NOTICE = 'Only the owner of this bot can use this button.';

export interface DiscordConfigState {
  status: IMStatus;
  ownerUserId: string | null;
  saveErrorStatus?: IMStatus;
}

export interface DiscordLifecycleSource {
  announce?: boolean;
}

export class DiscordIM extends BaseIM implements ChannelIM {
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly cardActionHandlers = new Set<CardActionHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly gateway: DiscordGateway;
  private readonly questionRespondents = new Map<string, { respondent: string; closed: boolean }>();
  private readonly cardSpecs = new Map<string, InteractiveCardSpec>();

  private status: IMStatus = { kind: 'idle' };
  private ownerUserId = '';
  private configVersion = 0;
  private dmResolverClient: unknown = null;
  private dmResolver: ((userId: string) => Promise<DMChannelLike>) | null = null;
  private readonly dmMessageQueues = new Map<string, Promise<void>>();
  private readonly messageCache = new Map<string, { message: FetchedMessage; assertCurrent: () => void }>();
  private suppressNextOnlineNotice = false;
  private pendingOfflineNotice = false;
  private runtimeOnlineAnnounced = false;
  private runtimeOnlineNotice: Promise<void> | null = null;
  private readonly runtimeOnlineNotices = new Set<Promise<void>>();
  private lifecycleAnnouncementEnabled = true;
  private lifecycleNoticesAllowed = true;
  private manualLifecycleNotice = false;
  private manualLifecycleNoticeSpent = false;
  private lifecycleSourceGeneration = 0;
  private lifecycleNoticeVersion = 0;
  private disposing = false;
  private readonly connectionRetry = new ConnectionRetry();
  private readonly finalTextOutbox: DiscordFinalTextOutbox;
  private deliveryBotId = '';
  private deliveryBindingGeneration = 0;
  private configUpdate: Promise<void> | null = null;
  private readonly finalTextAnchors = new Map<string, { assertCurrent(): void; restoreCredentialStamp(previous: string, current: string): void }>();

  constructor(host: IMHost, private readonly opts: DiscordIMOptions = {}) {
    super('discord', host);
    this.finalTextOutbox = new DiscordFinalTextOutbox({
      storage: () => this.opts.finalTextStorage?.() ?? null,
      identity: () => `${this.deliveryBotId}:${this.ownerUserId}`,
      ready: () => !this.disposing && !this.configUpdate && this.status.kind === 'connected',
      prepare: lane => this.captureTools(lane).prepareSend(lane),
      warn: code => this.log.warn(code),
    });
    const events: DiscordGatewayEvents = {
      onStatus: (s) => this.setStatus(s),
      onDmMessage: (m) => {
        void this.handleDmMessage(m as unknown as MessageLike);
      },
      onGuildMessage: (m) => {
        void this.handleGuildMessage(m as unknown as GuildMessageLike);
      },
      onButtonInteraction: (i) => {
        void this.handleButtonInteraction(i as unknown as ButtonInteractionLike);
      },
    };
    this.gateway = opts.gatewayFactory?.(events) ?? createDiscordGateway(events, opts.gatewayOptions);
  }

  init(source?: boolean | DiscordLifecycleSource): Promise<void> {
    return this.initChecked(undefined, source);
  }

  async initChecked(check?: () => void, source?: boolean | DiscordLifecycleSource): Promise<void> {
    this.disposing = false;
    this.finalTextOutbox.start();
    this.suppressNextOnlineNotice = false;
    this.runtimeOnlineNotice = null;
    this.runtimeOnlineAnnounced = false;
    this.lifecycleNoticeVersion += 1;
    this.lifecycleNoticesAllowed = this.acceptLifecycleSource(source);
    this.lifecycleAnnouncementEnabled = this.readLifecycleAnnouncement();
    const binding = this.readSavedBinding();
    const token = binding.token?.trim() ?? '';
    this.ownerUserId = binding.ownerUserId?.trim() ?? '';
    void this.finalTextOutbox.drain();
    if (!this.lifecycleNoticesActive) {
      this.clearRuntimeActiveMarker();
    }
    if (!token) {
      this.setStatus({ kind: 'idle' });
      return;
    }

    this.pendingOfflineNotice = this.lifecycleNoticesActive && Boolean(
      this.ownerUserId && this.host.secrets.read(this.key(RUNTIME_ACTIVE_SECRET_KEY)),
    );

    await this.reconnectPreviousGateway(token, check);
  }

  async dispose(source?: boolean | DiscordLifecycleSource): Promise<void> {
    this.disposing = true;
    this.allowLifecycleNotices(this.acceptLifecycleSource(source));
    this.finalTextOutbox.stop();
    this.connectionRetry.reset();
    const noticeDeadline = Date.now() + RUNTIME_NOTICE_SHUTDOWN_BUDGET_MS;
    await this.waitForRuntimeOnlineNotice(noticeDeadline);
    this.configVersion += 1;
    this.questionRespondents.clear();
    await this.announceRuntimeOffline(noticeDeadline);
    await this.destroyGateway();
    this.setStatus({ kind: 'idle' });
  }

  private async destroyGateway(): Promise<void> {
    this.messageCache.clear();
    await this.gateway.destroy();
  }

  private key(base: string): string {
    return `${this.opts.secretKeyPrefix ?? ''}${base}`;
  }

  private readSavedBinding() {
    return this.host.secrets.readDiscordBinding?.(this.opts.secretKeyPrefix ?? '') ?? {
      token: this.host.secrets.read(this.key(TOKEN_SECRET_KEY)),
      ownerUserId: this.host.secrets.read(this.key(OWNER_USER_ID_SECRET_KEY)),
    };
  }

  getConfigState(saveErrorStatus?: IMStatus): DiscordConfigState {
    return {
      status: this.status,
      ownerUserId: this.ownerUserId || null,
      ...(saveErrorStatus ? { saveErrorStatus } : {}),
    };
  }

  getOwnerUserId(): string {
    return this.ownerUserId;
  }

  getFinalTextDeliveryStatus(laneId?: string) { return this.finalTextOutbox.summary(laneId); }

  async commitFinalText(requestId: string, laneId: string, markdown: string, progressMessageId?: string) {
    while (this.configUpdate) await this.configUpdate;
    const anchor = this.finalTextAnchors.get(`${laneId}:${requestId}`);
    if (!anchor) throw new DiscordOperationError('DISCORD_REPLY_ANCHOR_UNAVAILABLE');
    anchor.assertCurrent();
    const { text, imageUrls } = markdownToDiscord(markdown);
    const state = await this.finalTextOutbox.complete(requestId, laneId, text, progressMessageId);
    while (this.configUpdate) await this.configUpdate;
    anchor.assertCurrent();
    this.finalTextAnchors.delete(`${laneId}:${requestId}`);
    return { state, assertCurrent: anchor.assertCurrent, imageAbsPaths: this.resolveImageFiles(imageUrls).map(file => file.attachment) };
  }

  captureTools(boundLane?: string, assertAccess: () => void = () => undefined, requesterIsOwner = true) {
    const appId = this.botContextId || this.deliveryBotId;
    const generation = this.deliveryBindingGeneration;
    const account = this.host.accountScope?.capture();
    const ownerId = this.ownerUserId;
    return createDiscordOperations({
      client: () => this.status.kind === 'connected' ? this.gateway.client : null,
      ownerId,
      boundLane,
      ...(this.opts.finalTextStorage ? { authorizationStamp: (lane: string) => this.opts.finalTextStorage!().authorizationStamp(lane) } : {}),
      laneEnabled: lane => this.laneAdmits(lane, requesterIsOwner),
      assertCurrent: () => {
        assertAccess();
        if (this.disposing || this.ownerUserId !== ownerId || (this.botContextId || this.deliveryBotId) !== appId || generation !== this.deliveryBindingGeneration ||
            (this.host.accountScope && (!account || !this.host.accountScope.isCurrent(account)))) {
          throw new DiscordOperationError('DISCORD_IDENTITY_CHANGED');
        }
      },
    });
  }

  async downloadHistoryAttachments(laneId: string, message: DiscordHistoryMessage): Promise<Pick<IMMessageEvent, 'attachments' | 'unsupported'>> {
    const tools = this.captureTools(laneId);
    tools.assertCurrent();
    const lane = decodeDiscordLaneUserId(laneId);
    if (!lane || discordLaneTargetChannelId(lane) !== message.channelId) throw new DiscordOperationError('DISCORD_LANE_DENIED');
    const stagedDiscards: Array<() => Promise<void>> = [];
    try {
      const event = await normalizeInboundMessage({
        id: message.id, channelId: message.channelId, author: { id: message.author.id },
        attachments: message.attachments,
      }, {
        contextId: this.botContextId,
        download: async url => { tools.assertCurrent(); const bytes = await downloadUrl(url, this.opts.requestAttachment); tools.assertCurrent(); return bytes; },
        media: this.host.media, files: this.host.files, stagedDiscards,
      });
      tools.assertCurrent();
      return event ?? { attachments: [], unsupported: [{ type: 'download', label: 'Historical message unavailable' }] };
    } catch (error) {
      for (const discard of stagedDiscards) await discard().catch(() => undefined);
      throw error;
    }
  }

  async setConfig(payload: unknown, assertCommit?: () => void, assertSavedBindingWritable?: () => void): Promise<DiscordConfigState> {
    const scope = this.host.secrets.prepareDiscordBinding && this.host.accountScope;
    const account = scope?.capture();
    const check = scope ? () => {
      assertCommit?.();
      if (account == null || !scope.isCurrent(account)) throw new Error('[IM_NOT_READY] IM account changed');
    } : assertCommit;
    while (this.configUpdate) await this.configUpdate;
    const update = Promise.withResolvers<void>();
    this.configUpdate = update.promise;
    try {
      await this.finalTextOutbox.drain();
      return await this.applyConfig(payload, check, assertSavedBindingWritable ?? check);
    } finally {
      this.configUpdate = null;
      update.resolve();
      void this.finalTextOutbox.drain();
    }
  }

  private async applyConfig(payload: unknown, assertCommit?: () => void, assertSavedBindingWritable?: () => void): Promise<DiscordConfigState> {
    assertCommit?.();
    const configResult = (saveErrorStatus?: IMStatus) => this.getConfigState(saveErrorStatus);
    this.applyLifecycleAnnouncement(this.readLifecycleAnnouncement());
    const config = isRecord(payload) ? payload : {};
    const token = typeof config.token === 'string' ? config.token.trim() : '';
    const ownerUserId =
      typeof config.ownerUserId === 'string' ? config.ownerUserId.trim() : '';
    if (!this.host.secrets.isAvailable()) {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason() });
      return configResult();
    }
    const { token: previousToken, ownerUserId: previousOwnerUserId } = this.readSavedBinding();
    const previousRuntimeOwnerUserId = this.ownerUserId;
    const previousDeliveryBotId = this.deliveryBotId;
    const store = this.opts.finalTextStorage?.();
    store?.assertCurrent();
    const previousCredentialStamp = store?.credentialStamp?.();
    const rollback = () => {
      store?.assertCurrent();
      const tokenRestored = this.restoreSecret(this.key(TOKEN_SECRET_KEY), previousToken);
      const ownerRestored = this.restoreSecret(this.key(OWNER_USER_ID_SECRET_KEY), previousOwnerUserId);
      this.ownerUserId = previousOwnerUserId?.trim() || previousRuntimeOwnerUserId;
      this.deliveryBotId = previousDeliveryBotId;
      if (tokenRestored && ownerRestored && previousCredentialStamp !== undefined) {
        const current = store!.credentialStamp!();
        this.finalTextOutbox.restoreCredentialStamp(previousCredentialStamp);
        for (const anchor of this.finalTextAnchors.values()) anchor.restoreCredentialStamp(previousCredentialStamp, current);
      }
    };

    const nextOwnerUserId = ownerUserId || previousOwnerUserId?.trim() || this.ownerUserId;
    const persistConfig = () => {
      assertCommit?.();
      const nextToken = token || previousToken;
      if (nextToken && this.host.secrets.prepareDiscordBinding) {
        if (nextToken === previousToken && nextOwnerUserId === (previousOwnerUserId ?? '')) return true;
        const commit = this.host.secrets.prepareDiscordBinding(this.opts.secretKeyPrefix ?? '', nextToken, nextOwnerUserId);
        return commit?.(assertCommit) ?? false;
      }
      const tokenSaved = token && token !== previousToken ? this.host.secrets.write(this.key(TOKEN_SECRET_KEY), token) : true;
      const ownerUserIdSaved = ownerUserId && ownerUserId !== previousOwnerUserId
        ? this.host.secrets.write(this.key(OWNER_USER_ID_SECRET_KEY), ownerUserId)
        : true;
      if (tokenSaved && ownerUserIdSaved) return true;
      rollback();
      return false;
    };
    const deferred = Boolean(token && (assertCommit || this.host.secrets.prepareDiscordBinding));
    if (!deferred && !persistConfig()) {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason() });
      return configResult();
    }

    let wasConnectedBeforeReconnect = false;
    if (token) {
      this.connectionRetry.reset();
      this.configVersion += 1;
      this.questionRespondents.clear();
      wasConnectedBeforeReconnect = this.status.kind === 'connected';
      await this.destroyGateway();
      try {
        store?.assertCurrent();
        assertCommit?.();
        if (!deferred) this.ownerUserId = nextOwnerUserId;
        this.suppressNextOnlineNotice = true;
        if (deferred) {
          await this.gateway.connect(token, () => {
            if (!persistConfig()) throw new Error(secretWriteFailedReason());
            this.ownerUserId = nextOwnerUserId;
          }, assertCommit);
        } else {
          await this.gateway.connect(token);
          store?.assertCurrent();
        }
      } catch (err) {
        this.suppressNextOnlineNotice = false;
        const failedStatus = mapDiscordLoginErrorToStatus(err);
        try {
          assertCommit?.();
          const msg = err instanceof Error ? err.message : String(err);
          this.log.warn(`discord gateway connect failed from set-config: ${msg}`);
          this.setStatus(failedStatus);
          if (!deferred) rollback();
        } finally {
          if (previousToken && this.host.secrets.isAvailable()) {
            await this.reconnectPreviousGateway(previousToken, assertSavedBindingWritable);
          }
        }
        assertCommit?.();
        return configResult(failedStatus);
      }
    } else if (nextOwnerUserId !== this.ownerUserId) {
      this.configVersion += 1;
      this.questionRespondents.clear();
      this.ownerUserId = nextOwnerUserId;
    }
    if (deferred) {
      try { assertCommit?.(); }
      catch { return configResult(); }
    }
    try { this.finalTextOutbox.invalidate(); } catch { this.log.warn('DISCORD_OUTBOX_INVALIDATION_FAILED'); }
    this.deliveryBindingGeneration++;
    if (token) {
      this.markRuntimeActive();
      const linkedNoticeConfigVersion = this.configVersion;
      await this.sendOwnerNoticeWithTimeout(
        nextOwnerUserId, 'linked', OWNER_NOTICE_TIMEOUT_MS,
        () => { assertCommit?.(); return this.isOwnerNoticeCurrent(linkedNoticeConfigVersion, nextOwnerUserId); },
      );
      if (wasConnectedBeforeReconnect && this.status.kind === 'connected') this.suppressNextOnlineNotice = false;
    }
    return configResult();
  }

  async reconnect(check?: () => void, source?: DiscordLifecycleSource): Promise<DiscordConfigState> {
    check?.();
    this.connectionRetry.reset();
    const version = ++this.configVersion;
    await this.destroyGateway();
    check?.();
    if (this.disposing || version !== this.configVersion) return this.getConfigState();
    this.allowLifecycleNotices(this.acceptLifecycleSource(source));
    if (source?.announce === true) {
      this.runtimeOnlineNotice = null;
      this.runtimeOnlineAnnounced = false;
      this.suppressNextOnlineNotice = false;
    }
    const binding = this.readSavedBinding();
    this.ownerUserId = binding.ownerUserId?.trim() ?? '';
    if (binding.token) await this.reconnectPreviousGateway(binding.token, check);
    else this.setStatus({ kind: 'idle' });
    return this.getConfigState();
  }

  async disconnect(check?: () => void): Promise<{ status: IMStatus }> {
    check?.();
    try { this.finalTextOutbox.invalidate(); } catch { this.log.warn('DISCORD_OUTBOX_INVALIDATION_FAILED'); }
    this.deliveryBindingGeneration++;
    this.connectionRetry.reset();
    this.configVersion += 1;
    this.questionRespondents.clear();
    const disconnectedNoticeConfigVersion = this.configVersion;
    const disconnectedOwnerUserId = this.ownerUserId;
    this.ownerUserId = '';
    const noticeDeadline = Date.now() + OWNER_NOTICE_TIMEOUT_MS;
    await this.waitForRuntimeOnlineNotice(noticeDeadline, OWNER_NOTICE_TIMEOUT_MS);
    check?.();
    await this.sendOwnerNoticeWithTimeout(
      disconnectedOwnerUserId,
      'disconnected',
      Math.max(0, noticeDeadline - Date.now()),
      () => { check?.(); return this.configVersion === disconnectedNoticeConfigVersion && !this.ownerUserId; },
    );
    check?.();
    this.host.secrets.remove(this.key(TOKEN_SECRET_KEY));
    this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET_KEY));
    this.clearRuntimeActiveMarker();
    this.pendingOfflineNotice = false;
    this.runtimeOnlineAnnounced = false;
    await this.destroyGateway();
    this.setStatus({ kind: 'idle' });
    return { status: this.status };
  }

  registerIpc(): void {
    if (this.opts.ipc === false) return;

    this.host.ipc.handle('discordBot:set-config', (payload) => this.setConfig(payload));
    this.host.ipc.handle('discordBot:reconnect', () => this.reconnect());

    this.host.ipc.handle('discordBot:get-status', () => ({
      status: this.status,
      ownerUserId: this.ownerUserId || null,
      lifecycleAnnouncement: this.readLifecycleAnnouncement(),
    }));

    this.host.ipc.handle('discordBot:set-lifecycle-announcement', (payload) => {
      if (!isRecord(payload) || typeof payload.enabled !== 'boolean') {
        return this.host.ipc.throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      }
      const enabled = payload.enabled;
      if (!this.setLifecycleAnnouncement(enabled)) {
        return {
          ok: false,
          lifecycleAnnouncement: this.readLifecycleAnnouncement(),
        };
      }
      return { ok: true, lifecycleAnnouncement: enabled };
    });

    this.host.ipc.handle('discordBot:disconnect', () => this.disconnect());

    this.host.ipc.handle('discordBot:list-channels', () => ({
      status: this.status,
      guilds: this.listGuilds(),
    }));
    this.host.ipc.handle('discordBot:get-channel-access', () => this.getChannelAccess());
    this.host.ipc.handle('discordBot:set-channel-access', payload => this.setChannelAccess(payload));
  }

  listGuilds(): DiscordGuildInfo[] {
    return listBotGuilds(this.gateway.client as unknown as DirectoryClientLike | null);
  }

  getChannelAccess(): DiscordChannelAccessConfig {
    return this.readChannelAccess();
  }

  setChannelAccess(payload: unknown): DiscordChannelAccessConfig {
    const write = this.opts.channelAccess?.write;
    if (!write) return this.host.ipc.throwIpcError('INVALID_PARAMS', 'channel access is not available');
    return write.call(this.opts.channelAccess, normalizeDiscordChannelAccess(payload));
  }

  private laneAdmits(lane: DiscordLane, isOwner: boolean): boolean {
    const access = this.readChannelAccess();
    if (isDiscordLaneAdmitted(access, lane, isOwner)) return true;
    if (isOwner || !isDiscordLaneEnabled(access, lane)) return false;
    try {
      return this.opts.admitMember?.(lane) === true;
    } catch {
      return false;
    }
  }

  private readChannelAccess(): DiscordChannelAccessConfig {
    try {
      return normalizeDiscordChannelAccess(this.opts.channelAccess?.read() ?? EMPTY_DISCORD_CHANNEL_ACCESS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord channel access read failed (treated as closed): ${msg}`);
      return EMPTY_DISCORD_CHANNEL_ACCESS;
    }
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onCardAction(handler: CardActionHandler): () => void {
    this.cardActionHandlers.add(handler);
    return () => this.cardActionHandlers.delete(handler);
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  sendText(
    userId: string,
    text: string,
  ): Promise<{ messageId: string }> {
    return this.requireTargetChannel(userId).then(async (channel) => {
      const result = await sendChunked(channel, text);
      return { messageId: result.firstMessageId };
    });
  }

  async sendMarkdownText(
    userId: string,
    markdown: string,
  ): Promise<{ messageId: string }> {
    const channel = await this.requireTargetChannel(userId);
    const { text, imageUrls } = markdownToDiscord(markdown);
    const files = this.resolveImageFiles(imageUrls);

    if (files.length === 0) {
      const result = await sendChunked(channel, text);
      return { messageId: result.firstMessageId };
    }

    const chunks = chunkDiscordText(text);
    const fileBatches = batchDiscordUploadFiles(files);
    const firstBatch = fileBatches[0];
    if (!firstBatch) {
      const result = await sendChunked(channel, text);
      return { messageId: result.firstMessageId };
    }
    const remainingBatches = fileBatches.slice(1);
    const firstPayload: { content?: string; files: DiscordFilePayload[] } = {
      files: firstBatch,
    };
    const firstChunk = chunks[0] ?? '';
    if (firstChunk.length > 0) {
      firstPayload.content = firstChunk;
    }
    const firstSent = await channel.send(firstPayload);
    const firstMessageId = encodeMessageId(channel.id, firstSent.id);

    for (const chunk of chunks.slice(1)) {
      await channel.send(chunk);
    }
    for (const batch of remainingBatches) {
      await channel.send({ files: batch });
    }
    return { messageId: firstMessageId };
  }

  async sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: { questionRespondentId?: string },
  ): Promise<{ messageId: string }> {
    const generation = this.configVersion;
    const channel = await this.requireTargetChannel(userId);
    const file = completeCommandFile(spec);
    const sent = await channel.send({ ...buildCardMessage(spec), ...(file ? { files: [file] } : {}) });
    const messageId = encodeMessageId(channel.id, sent.id);
    this.cardSpecs.set(messageId, cloneCardSpec(spec));
    if (opts?.questionRespondentId && generation === this.configVersion) {
      this.questionRespondents.set(messageId, { respondent: opts.questionRespondentId, closed: false });
      while (this.questionRespondents.size > 512) this.questionRespondents.delete(this.questionRespondents.keys().next().value!);
    }
    return { messageId };
  }

  async updateInteractiveCard(messageId: string, spec: InteractiveCardSpec, opts?: { questionRespondentId?: string; questionClosed?: boolean }): Promise<void> {
    const question = this.questionRespondents.get(messageId);
    if (opts?.questionRespondentId && (!question || question.respondent !== opts.questionRespondentId || question.closed)) throw new Error('stale question');
    if (opts?.questionClosed && question) question.closed = true;
    const message = await this.fetchMessage(messageId);
    await message.edit({ content: '', ...buildCardMessage(spec) });
    this.cardSpecs.set(messageId, cloneCardSpec(spec));
  }

  async patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    const message = await this.fetchMessage(messageId, { cleanup: !markdown.trim() });
    if (!markdown.trim()) {
      await message.delete();
      this.cardSpecs.delete(messageId);
      return;
    }
    const { text } = markdownToDiscord(markdown);
    await message.edit({
      content: text.slice(0, 2000),
      embeds: [],
      components: [],
    });
    this.cardSpecs.delete(messageId);
  }

  async startStreamingText(
    userId: string,
    initial?: string,
  ): Promise<StreamingTextHandle> {
    const channel = await this.requireTargetChannel(userId);
    const assertCurrent = channel.assertCurrent ?? (() => undefined);
    return startStreaming(
      {
        send: async (text) => {
          const sent = await channel.send(text);
          return encodeMessageId(channel.id, sent.id);
        },
        edit: async (messageId, text) => {
          assertCurrent();
          const message = await this.fetchMessage(messageId);
          assertCurrent();
          await message.edit(text);
        },
        markdownToDiscord,
        remove: async (messageId) => {
          const message = await this.fetchMessage(messageId, { cleanup: true });
          await message.delete();
        },
        chunk: chunkDiscordFinalText,
        resolveImageUrl: this.opts.resolveImageUrl,
        uploadImages: async (messageId, absPaths) => {
          await this.uploadImages(messageId, absPaths, assertCurrent);
        },
      },
      initial,
    );
  }

  async sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
  ): Promise<SendFileResult> {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (stat.size === 0) return { ok: false, reason: 'EMPTY' };
    if (stat.size >= DISCORD_CREATE_MESSAGE_MAX_BYTES) return { ok: false, reason: 'TOO_LARGE' };

    try {
      const channel = await this.requireTargetChannel(userId);
      const sent = await channel.send({
        files: [{ attachment: absPath, name: displayName ?? path.basename(absPath) }],
      });
      return { ok: true, messageId: encodeMessageId(channel.id, sent.id) };
    } catch (err) {
      return { ok: false, reason: isPayloadTooLarge(err) ? 'TOO_LARGE' : 'UPLOAD_FAIL' };
    }
  }

  async reactToMessage(messageId: string, emoji: string): Promise<string | null> {
    try {
      const { channelId, messageId: nativeMessageId } = decodeMessageId(messageId);
      const channel = await this.fetchChannel(channelId);
      const message = await channel.messages.fetch(nativeMessageId);
      const reaction = processingReaction(emoji);
      await message.react(reaction);
      return reaction;
    } catch {
      return null;
    }
  }

  async removeMessageReaction(messageId: string, reactionToken: string): Promise<void> {
    const { channelId, messageId: nativeMessageId } = decodeMessageId(messageId);
    const channel = await this.fetchChannel(channelId);
    const message = await channel.messages.fetch(nativeMessageId);
    await message.reactions.resolve(reactionToken)?.users.remove(this.gateway.client?.user?.id);
  }

  getStatus(): IMStatus {
    return this.status;
  }

  get botContextId(): string {
    return this.gateway.appId;
  }

  private restoreSecret(key: string, previousValue: string | null): boolean {
    if (this.host.secrets.read(key) === previousValue) return true;
    if (previousValue === null) {
      this.host.secrets.remove(key);
      return this.host.secrets.read(key) === null;
    }
    return this.host.secrets.write(key, previousValue) && this.host.secrets.read(key) === previousValue;
  }

  getLifecycleAnnouncement(): boolean {
    return this.readLifecycleAnnouncement();
  }

  setLifecycleAnnouncement(enabled: boolean): boolean {
    if (!this.writeLifecycleAnnouncement(enabled)) return false;
    this.applyLifecycleAnnouncement(enabled);
    return true;
  }

  private readLifecycleAnnouncement(): boolean {
    const stored = this.host.secrets.read(this.key(LIFECYCLE_ANNOUNCEMENT_SECRET_KEY));
    return stored == null ? this.opts.lifecycleAnnouncementDefault ?? true : stored !== 'false';
  }

  private acceptLifecycleSource(source?: boolean | DiscordLifecycleSource): boolean {
    const announce = source && typeof source === 'object' ? source.announce : undefined;
    const automatic = this.opts.automaticLifecycleNotices ?? true;
    this.lifecycleSourceGeneration += 1;
    this.manualLifecycleNoticeSpent = false;
    this.manualLifecycleNotice = announce === true && !automatic;
    return announce ?? automatic;
  }

  private finishManualLifecycleNotice(): void {
    this.manualLifecycleNotice = false;
    const automatic = this.opts.automaticLifecycleNotices ?? true;
    if (this.lifecycleNoticesAllowed === automatic) return;
    this.manualLifecycleNoticeSpent = true;
    const generation = this.lifecycleSourceGeneration;
    const revert = (): void => {
      if (generation !== this.lifecycleSourceGeneration) return;
      if (this.runtimeOnlineNotices.size > 0) {
        void Promise.all(this.runtimeOnlineNotices).then(revert);
        return;
      }
      this.allowLifecycleNotices(automatic);
    };
    revert();
  }

  private get lifecycleNoticesActive(): boolean {
    return this.lifecycleAnnouncementEnabled && this.lifecycleNoticesAllowed;
  }

  private allowLifecycleNotices(allowed: boolean): void {
    if (this.lifecycleNoticesAllowed === allowed) return;
    this.lifecycleNoticesAllowed = allowed;
    this.lifecycleNoticeVersion += 1;
    this.pendingOfflineNotice = false;
    if (!allowed) this.clearRuntimeActiveMarker();
  }

  private writeLifecycleAnnouncement(enabled: boolean): boolean {
    try {
      if (!this.host.secrets.isAvailable()) return false;
      return this.host.secrets.write(this.key(LIFECYCLE_ANNOUNCEMENT_SECRET_KEY), String(enabled));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord lifecycle announcement preference write threw: ${msg}`);
      return false;
    }
  }

  private applyLifecycleAnnouncement(enabled: boolean): void {
    if (this.lifecycleAnnouncementEnabled === enabled) {
      if (!enabled) {
        this.pendingOfflineNotice = false;
        this.clearRuntimeActiveMarker();
      } else if (
        !this.disposing &&
        this.status.kind === 'connected' &&
        this.ownerUserId &&
        this.gateway.client
      ) {
        this.markRuntimeActive();
      }
      return;
    }

    this.lifecycleAnnouncementEnabled = enabled;
    this.lifecycleNoticeVersion += 1;
    this.runtimeOnlineNotice = null;
    this.runtimeOnlineAnnounced = false;
    this.pendingOfflineNotice = false;
    this.suppressNextOnlineNotice = false;

    if (!enabled) {
      this.clearRuntimeActiveMarker();
      return;
    }
    if (
      !this.disposing &&
      this.status.kind === 'connected' &&
      this.ownerUserId &&
      this.gateway.client
    ) {
      this.markRuntimeActive();
    }
  }

  private async reconnectPreviousGateway(previousToken: string | null, check?: () => void): Promise<void> {
    check?.();
    const token = previousToken?.trim() ?? '';
    if (!token || !this.host.secrets.isAvailable()) return;
    const version = this.configVersion;
    try {
      if (check) await this.gateway.connect(token, check, check);
      else await this.gateway.connect(token);
      if (version === this.configVersion) this.connectionRetry.reset();
    } catch (err) {
      check?.();
      if (this.disposing || version !== this.configVersion) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord gateway reconnect to previous config failed: ${msg}`);
      this.setStatus(mapDiscordLoginErrorToStatus(err));
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (['TokenInvalid', 'DisallowedIntents', 'InvalidIntents', 4004, 4010, 4011, 4012, 4013, 4014].includes(code as string | number)) return;
      this.connectionRetry.schedule(() => {
        if (this.disposing || version !== this.configVersion) return;
        void this.reconnectPreviousGateway(token, check).catch(() => {});
      });
    }
  }

  private setStatus(s: IMStatus): void {
    const previous = this.status;
    this.status = s;
    if (s.kind === 'connected' && !this.disposing) {
      this.deliveryBotId = this.botContextId;
      void this.finalTextOutbox.drain();
    }
    if (this.opts.ipc !== false) {
      this.host.ipc.broadcast('discordBot:status-change', { status: s });
    }
    for (const h of this.statusHandlers) {
      try {
        h(s);
      } catch {
      }
    }
    if (
      s.kind === 'connected' &&
      previous.kind !== 'connected' &&
      !this.disposing &&
      this.shouldQueueRuntimeOnlineNotice()
    ) {
      this.queueRuntimeOnlineNotice();
    }
    if (this.manualLifecycleNotice && s.kind !== 'connecting') this.finishManualLifecycleNotice();
  }

  private shouldQueueRuntimeOnlineNotice(): boolean {
    if (!this.lifecycleNoticesActive || this.manualLifecycleNoticeSpent) return false;
    if (this.runtimeOnlineNotice) return false;
    return this.suppressNextOnlineNotice || this.pendingOfflineNotice || !this.runtimeOnlineAnnounced;
  }

  private queueRuntimeOnlineNotice(): void {
    const expectedConfigVersion = this.configVersion;
    const expectedOwnerUserId = this.ownerUserId;
    const expectedLifecycleNoticeVersion = this.lifecycleNoticeVersion;
    const notice = this.announceRuntimeOnline(
      expectedConfigVersion,
      expectedOwnerUserId,
      expectedLifecycleNoticeVersion,
    ).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord runtime online notice failed: ${msg}`);
    });
    this.runtimeOnlineNotice = notice;
    this.runtimeOnlineNotices.add(notice);
    void notice.finally(() => {
      this.runtimeOnlineNotices.delete(notice);
      if (this.runtimeOnlineNotice === notice) {
        this.runtimeOnlineNotice = null;
      }
    });
  }

  private async waitForRuntimeOnlineNotice(
    deadlineMs: number,
    maxWaitMs = RUNTIME_ONLINE_NOTICE_WAIT_TIMEOUT_MS,
  ): Promise<void> {
    if (this.runtimeOnlineNotices.size === 0) return;
    const notice = Promise.all(this.runtimeOnlineNotices);
    const remainingBudgetMs = Math.max(0, deadlineMs - Date.now());
    const timeoutMs = Math.min(maxWaitMs, remainingBudgetMs);
    if (timeoutMs <= 0) {
      this.log.warn('discord runtime online notice wait skipped because shutdown budget expired');
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      await Promise.race([
        notice,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        this.log.warn(`discord runtime online notice wait timed out after ${timeoutMs}ms`);
      }
    }
  }

  private async announceRuntimeOnline(
    expectedConfigVersion: number,
    expectedOwnerUserId: string,
    expectedLifecycleNoticeVersion: number,
  ): Promise<void> {
    if (!this.isLifecycleNoticeCurrent(
      expectedConfigVersion,
      expectedOwnerUserId,
      expectedLifecycleNoticeVersion,
    )) {
      return;
    }

    this.markRuntimeActive();

    const suppressOnline = this.suppressNextOnlineNotice;
    this.suppressNextOnlineNotice = false;

    if (this.pendingOfflineNotice) {
      const sent = await this.sendOwnerNotice(
        expectedOwnerUserId,
        'offlineNotice',
        () => this.isLifecycleNoticeCurrent(
          expectedConfigVersion,
          expectedOwnerUserId,
          expectedLifecycleNoticeVersion,
        ),
      );
      if (!this.isLifecycleNoticeCurrent(
        expectedConfigVersion,
        expectedOwnerUserId,
        expectedLifecycleNoticeVersion,
      )) {
        return;
      }
      if (sent) {
        this.pendingOfflineNotice = false;
      }
    }

    if (!this.isLifecycleNoticeCurrent(
      expectedConfigVersion,
      expectedOwnerUserId,
      expectedLifecycleNoticeVersion,
    )) {
      return;
    }
    if (this.disposing) return;
    if (suppressOnline) {
      this.runtimeOnlineAnnounced = true;
      return;
    }

    if (!this.runtimeOnlineAnnounced) {
      const sent = await this.sendOwnerNotice(
        expectedOwnerUserId,
        'online',
        () => this.isLifecycleNoticeCurrent(
          expectedConfigVersion,
          expectedOwnerUserId,
          expectedLifecycleNoticeVersion,
        ),
      );
      if (!this.isLifecycleNoticeCurrent(
        expectedConfigVersion,
        expectedOwnerUserId,
        expectedLifecycleNoticeVersion,
      )) {
        return;
      }
      if (sent) {
        this.runtimeOnlineAnnounced = true;
      }
    }
  }

  private isOwnerNoticeCurrent(
    expectedConfigVersion: number,
    expectedOwnerUserId: string,
  ): boolean {
    return Boolean(
      expectedOwnerUserId &&
      this.configVersion === expectedConfigVersion &&
      this.ownerUserId === expectedOwnerUserId,
    );
  }

  private isLifecycleNoticeCurrent(
    expectedConfigVersion: number,
    expectedOwnerUserId: string,
    expectedLifecycleNoticeVersion: number,
  ): boolean {
    return Boolean(
      this.lifecycleNoticesActive &&
      this.lifecycleNoticeVersion === expectedLifecycleNoticeVersion &&
      this.isOwnerNoticeCurrent(expectedConfigVersion, expectedOwnerUserId),
    );
  }

  private async announceRuntimeOffline(deadlineMs?: number): Promise<void> {
    if (!this.lifecycleNoticesActive) {
      this.pendingOfflineNotice = false;
      this.clearRuntimeActiveMarker();
      return;
    }
    if (!this.ownerUserId) return;
    if (!this.gateway.client) return;
    if (!this.host.secrets.read(this.key(RUNTIME_ACTIVE_SECRET_KEY)) && this.status.kind !== 'connected') return;

    const expectedConfigVersion = this.configVersion;
    const expectedOwnerUserId = this.ownerUserId;
    const expectedLifecycleNoticeVersion = this.lifecycleNoticeVersion;
    const timeoutMs = deadlineMs !== undefined
      ? Math.min(RUNTIME_OFFLINE_NOTICE_TIMEOUT_MS, Math.max(0, deadlineMs - Date.now()))
      : RUNTIME_OFFLINE_NOTICE_TIMEOUT_MS;
    const sent = await this.sendOwnerNoticeWithTimeout(
      expectedOwnerUserId,
      'offline',
      timeoutMs,
      () => this.isLifecycleNoticeCurrent(
        expectedConfigVersion,
        expectedOwnerUserId,
        expectedLifecycleNoticeVersion,
      ),
    );
    if (!this.isLifecycleNoticeCurrent(
      expectedConfigVersion,
      expectedOwnerUserId,
      expectedLifecycleNoticeVersion,
    )) {
      return;
    }
    if (sent && !this.pendingOfflineNotice) {
      this.clearRuntimeActiveMarker();
    } else {
      this.markRuntimeActive();
    }
  }

  private markRuntimeActive(): void {
    try {
      if (!this.lifecycleNoticesActive) return;
      if (!this.host.secrets.isAvailable()) return;
      const ok = this.host.secrets.write(this.key(RUNTIME_ACTIVE_SECRET_KEY), String(Date.now()));
      if (!ok) this.log.warn('discord runtime active marker write failed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord runtime active marker write threw: ${msg}`);
    }
  }

  private clearRuntimeActiveMarker(): void {
    try {
      this.host.secrets.remove(this.key(RUNTIME_ACTIVE_SECRET_KEY));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord runtime active marker remove threw: ${msg}`);
    }
  }

  private async sendOwnerNoticeWithTimeout(
    userId: string,
    phase: OwnerNoticePhase,
    timeoutMs: number,
    isCurrent?: OwnerNoticeGuard,
  ): Promise<boolean> {
    if (timeoutMs <= 0) {
      this.log.warn(`discord owner ${phase} notice skipped because timeout budget expired`);
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    let active = true;
    const guardedIsCurrent = () => active && (!isCurrent || isCurrent());
    try {
      return await Promise.race([
        this.sendOwnerNotice(userId, phase, guardedIsCurrent),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            active = false;
            resolve(false);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        this.log.warn(`discord owner ${phase} notice timed out after ${timeoutMs}ms`);
      }
    }
  }

  private async sendOwnerNotice(
    userId: string,
    phase: OwnerNoticePhase,
    isCurrent?: OwnerNoticeGuard,
  ): Promise<boolean> {
    if (!userId) return false;
    if (!this.gateway.client) return false;

    try {
      if (isCurrent && !isCurrent()) return false;
      const text = this.resolveOwnerNoticeText(phase);
      const channel = await this.requireDmChannel(userId);
      if (isCurrent && !isCurrent()) return false;
      await sendChunked(channel, text);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord owner ${phase} notice failed: ${msg}`);
      return false;
    }
  }

  private resolveOwnerNoticeText(phase: OwnerNoticePhase): string {
    const configured = this.opts.ownerNoticeText;
    const text =
      typeof configured === 'function' ? configured(phase) : configured?.[phase];
    return text?.trim() || DEFAULT_OWNER_NOTICES[phase];
  }

  private async handleDmMessage(m: MessageLike): Promise<void> {
    if (this.disposing) return;
    const acceptedOwnerUserId = this.ownerUserId;
    if (m.author.id !== acceptedOwnerUserId) return;
    if (this.isCompletedInput(m, m.author.id)) return;

    const acceptedContext = this.acceptedContext(acceptedOwnerUserId);
    return this.enqueueInbound(
      acceptedContext,
      dmMessageQueueKey(m),
      () => this.normalizeAndEmitDmMessage(m, acceptedContext),
    );
  }

  private async handleGuildMessage(m: GuildMessageLike): Promise<void> {
    if (this.disposing) return;
    const ownerUserId = this.ownerUserId;
    const botUserId = this.gateway.client?.user?.id ?? '';
    if (!ownerUserId || !botUserId) return;
    const lane = discordLaneOfChannel(m.guildId, m.channelId ?? m.channel?.id ?? '', m.channel);
    if (!lane) return;
    const isOwner = m.author.id === ownerUserId;
    if (!this.laneAdmits(lane, isOwner)) return;
    if (!isBotMentioned(m, botUserId)) return;

    const acceptedContext = this.acceptedContext(ownerUserId);
    const laneUserId = encodeDiscordLaneUserId(lane);
    if (this.isCompletedInput(m, laneUserId)) return;
    const ingress = this.captureTools(laneUserId, undefined, isOwner);
    return this.enqueueInbound(
      acceptedContext,
      laneUserId,
      () => this.normalizeAndEmitGuildMessage(m, lane, laneUserId, botUserId, acceptedContext, ingress.assertCurrent),
    );
  }

  private acceptedContext(ownerUserId: string): AcceptedContext {
    return { appId: this.gateway.appId, configVersion: this.configVersion, ownerUserId };
  }

  private isCompletedInput(message: MessageLike, laneId: string): boolean {
    try { return this.finalTextOutbox.hasCompleted(encodeMessageId(message.channelId ?? message.channel?.id ?? '', message.id), laneId); }
    catch { this.log.warn('DISCORD_OUTBOX_DEDUP_UNAVAILABLE'); return true; }
  }

  private enqueueInbound(
    acceptedContext: AcceptedContext,
    key: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const queueKey = `${acceptedContext.configVersion}:${key}`;
    const previous = this.dmMessageQueues.get(queueKey) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(run);

    this.dmMessageQueues.set(queueKey, current);
    void current.finally(() => {
      if (this.dmMessageQueues.get(queueKey) === current) {
        this.dmMessageQueues.delete(queueKey);
      }
    });
    return current;
  }

  private isAcceptedContextCurrent(acceptedContext: AcceptedContext): boolean {
    return (
      !this.disposing &&
      this.configVersion === acceptedContext.configVersion &&
      this.ownerUserId === acceptedContext.ownerUserId &&
      this.gateway.appId === acceptedContext.appId
    );
  }

  inboxGroupAuthority(event: IMMessageEvent): string | undefined {
    const lane = decodeDiscordLaneUserId(event.senderId);
    if (!lane || event.contextId !== this.gateway.appId || !event.speaker || event.speaker.isOwner !== (event.speaker.id === this.ownerUserId) ||
        event.chatId !== (lane.threadId || lane.channelId) || !this.laneAdmits(lane, event.speaker.isOwner)) return;
    const store = this.opts.finalTextStorage?.();
    store?.assertCurrent();
    return store?.authorizationStamp(event.senderId);
  }

  restoreInboxInput(event: IMMessageEvent): void {
    if (event.channelName !== 'discord' || event.contextId !== this.gateway.appId || this.getStatus().kind !== 'connected' ||
        (event.speaker ? !this.inboxGroupAuthority(event) : event.senderId !== this.ownerUserId)) {
      throw new DiscordOperationError('DISCORD_REPLY_ANCHOR_CHANGED');
    }
    this.rememberInboundAnchor(event);
  }

  private rememberInboundAnchor(event: IMMessageEvent): void {
    if (this.opts.finalTextStorage) {
      const store = this.opts.finalTextStorage();
      let authorization = store.authorizationStamp(event.senderId);
      const identity = `${this.deliveryBotId}:${this.ownerUserId}`;
      const generation = this.deliveryBindingGeneration;
      const lane = decodeDiscordLaneUserId(event.senderId);
      const requesterIsOwner = event.speaker?.isOwner === true;
      this.finalTextAnchors.set(`${event.senderId}:${event.messageId}`, { assertCurrent: () => {
        store.assertCurrent();
        if (this.disposing || generation !== this.deliveryBindingGeneration || identity !== `${this.deliveryBotId}:${this.ownerUserId}` ||
            authorization !== store.authorizationStamp(event.senderId) || (lane && !this.laneAdmits(lane, requesterIsOwner))) {
          throw new DiscordOperationError('DISCORD_REPLY_ANCHOR_CHANGED');
        }
      }, restoreCredentialStamp: (previous, current) => {
        if (!authorization.startsWith(`${previous}:`)) return;
        const restored = `${current}:${authorization.slice(previous.length + 1)}`;
        if (restored === store.authorizationStamp(event.senderId)) authorization = restored;
      } });
      while (this.finalTextAnchors.size > 1000) this.finalTextAnchors.delete(this.finalTextAnchors.keys().next().value!);
    }
  }

  private emitInbound(event: IMMessageEvent): void {
    this.rememberInboundAnchor(event);
    for (const h of this.messageHandlers) {
      try {
        h(event);
      } catch {
      }
    }
  }

  private async normalizeAndEmitDmMessage(
    m: MessageLike,
    acceptedContext: AcceptedContext,
  ): Promise<void> {
    const stagedDiscards: Array<() => Promise<void>> = [];
    try {
      const event = await normalizeInboundMessage(m, {
        contextId: acceptedContext.appId,
        download: url => downloadUrl(url, this.opts.requestAttachment),
        stagedDiscards,
        ...(this.host.media ? { media: this.host.media } : {}),
        ...(this.host.files ? { files: this.host.files } : {}),
      });
      if (!event) return;
      if (!this.isAcceptedContextCurrent(acceptedContext)) {
        for (const discard of stagedDiscards) await discard().catch(() => undefined);
        return;
      }
      if (this.hasInboundAdmission && await this.admitInbound(event)) return;
      this.emitInbound({ ...event, verifiedOwnerRespondentId: acceptedContext.ownerUserId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord inbound message failed: ${msg}`);
    }
  }

  private async normalizeAndEmitGuildMessage(
    m: GuildMessageLike,
    lane: DiscordLane,
    laneUserId: string,
    botUserId: string,
    acceptedContext: AcceptedContext,
    assertIngressCurrent: () => void,
  ): Promise<void> {
    const stagedDiscards: Array<() => Promise<void>> = [];
    let admissionCommitted = false;
    try {
      assertIngressCurrent();
      const isOwner = m.author.id === acceptedContext.ownerUserId;
      const channelName = lane.threadId ? m.channel?.parent?.name ?? m.channel?.name : m.channel?.name;
      const speakerName = m.member?.displayName ?? m.author.globalName ?? m.author.username ?? m.author.id;
      const event = await normalizeInboundMessage(
        m,
        {
          contextId: acceptedContext.appId,
          download: url => downloadUrl(url, this.opts.requestAttachment),
          stagedDiscards,
          ...(this.host.media ? { media: this.host.media } : {}),
          ...(this.host.files ? { files: this.host.files } : {}),
        },
        {
          senderId: laneUserId,
          text: stripBotMention(m.content ?? '', botUserId),
          interactionSource: {
            chatName: [m.guild?.name, channelName ? `#${channelName}` : undefined].filter(Boolean).join(' ') || undefined,
            ...(lane.threadId && m.channel?.name ? { threadName: m.channel.name } : {}),
            senderName: speakerName,
            messageUrl: `https://discord.com/channels/${lane.guildId}/${m.channelId ?? m.channel?.id}/${m.id}`,
          },
          speaker: {
            id: m.author.id,
            name: speakerName,
            ...(m.author.username ? { username: m.author.username } : {}),
            isOwner,
          },
        },
      );
      if (!event) return;
      assertIngressCurrent();
      event.assertCurrent = assertIngressCurrent;
      event.admissionCommitted = () => { admissionCommitted = true; };
      if (
        !this.isAcceptedContextCurrent(acceptedContext) ||
        !this.laneAdmits(lane, isOwner)
      ) {
        for (const discard of stagedDiscards) await discard().catch(() => undefined);
        return;
      }
      if (this.hasInboundAdmission && await this.admitInbound(event)) return;
      this.emitInbound(event);
    } catch (err) {
      if (!admissionCommitted) for (const discard of stagedDiscards) await discard().catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord guild inbound message failed: ${msg}`);
    }
  }

  private async handleButtonInteraction(i: ButtonInteractionLike): Promise<void> {
    if (this.disposing) return;
    const event = parseInteraction(i);
    if (!event) {
      await this.notifyExpiredInteraction(i);
      return;
    }
    const question = this.questionRespondents.get(event.messageId);
    const isQuestion = event.buttonId.startsWith('aq:') || (event.buttonId === DISCORD_CARD_PAGE_BUTTON_ID && !!question);
    if (isQuestion ? !question || question.closed || question.respondent !== i.user.id : i.user.id !== this.ownerUserId) {
      if (i.guildId) await this.notifyOwnerOnlyInteraction(i);
      return;
    }
    if (i.guildId) {
      const lane = decodeDiscordLaneUserId(event.senderId);
      if (!lane || !isDiscordLaneEnabled(this.readChannelAccess(), lane)
        || (isQuestion && !this.laneAdmits(lane, i.user.id === this.ownerUserId))) {
        await this.notifyExpiredInteraction(i);
        return;
      }
    }
    if (event.buttonId === DISCORD_CARD_PAGE_BUTTON_ID) {
      await this.handleCardPageInteraction(event, i);
      return;
    }

    event.actorId = i.user.id;
    event.actorIsOwner = i.user.id === this.ownerUserId;
    for (const h of this.cardActionHandlers) {
      try {
        h(event);
      } catch {
      }
    }
  }

  private resolveOwnerOnlyCardNotice(): string {
    const configured = this.opts.ownerOnlyCardNotice;
    const text = typeof configured === 'function' ? configured() : configured;
    return text?.trim() || DEFAULT_OWNER_ONLY_CARD_NOTICE;
  }

  private async notifyOwnerOnlyInteraction(i: ButtonInteractionLike): Promise<void> {
    const interaction = i as ButtonInteractionLike & {
      followUp?: (payload: { content: string; ephemeral?: boolean }) => Promise<unknown>;
    };
    try {
      await interaction.followUp?.({
        content: this.resolveOwnerOnlyCardNotice(),
        ephemeral: true,
      });
    } catch {
    }
  }

  private async handleCardPageInteraction(
    event: IMCardActionEvent,
    interaction: ButtonInteractionLike,
  ): Promise<void> {
    const page = event.payload.page;
    const spec = this.cardSpecs.get(event.messageId);
    if (!spec || typeof page !== 'number') {
      await this.notifyExpiredInteraction(interaction);
      return;
    }

    try {
      const message = await this.fetchMessage(event.messageId);
      await message.edit({ content: '', ...buildCardMessage(spec, { page }) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`discord card pagination failed: ${msg}`);
    }
  }

  private async requireDmChannel(userId: string): Promise<DMChannelLike> {
    const client = this.gateway.client as unknown as ClientLike | null;
    if (!client) throw new Error('discord gateway is not connected');
    if (client !== this.dmResolverClient || !this.dmResolver) {
      this.dmResolverClient = client;
      this.dmResolver = createDmResolver(client);
    }
    return this.dmResolver(userId);
  }

  private async requireTargetChannel(userId: string): Promise<DMChannelLike & { assertCurrent?: () => void }> {
    const lane = decodeDiscordLaneUserId(userId);
    if (!lane) return this.requireDmChannel(userId);
    const assertCurrent = this.captureLaneGuard(lane);
    assertCurrent();
    const first = await this.fetchLaneChannel(lane).finally(assertCurrent);
    return {
      id: first.id,
      assertCurrent,
      send: async (payload) => {
        assertCurrent();
        const channel = await this.fetchLaneChannel(lane);
        assertCurrent();
        const sent = await channel.send(payload);
        this.rememberMessage(encodeMessageId(channel.id, sent.id), sent, assertCurrent);
        return sent;
      },
    };
  }

  private captureLaneGuard(lane: DiscordLane): () => void {
    const identity = this.captureIdentityGuard();
    return () => {
      identity();
      if (!isDiscordLaneEnabled(this.readChannelAccess(), lane)) {
        throw new Error('discord channel is not enabled');
      }
    };
  }

  private captureIdentityGuard(): () => void {
    const appId = this.gateway.appId;
    const owner = this.ownerUserId;
    return () => {
      if (this.disposing || !appId || this.gateway.appId !== appId) {
        throw new DiscordOutputInvalidatedError('discord connection changed');
      }
      if (this.ownerUserId !== owner) throw new DiscordOutputInvalidatedError('discord owner changed');
    };
  }

  private async fetchLaneChannel(
    lane: DiscordLane,
  ): Promise<{ id: string; send(payload: unknown): Promise<SentMessageLike & FetchedMessage> }> {
    const client = this.gateway.client as unknown as {
      channels?: { fetch(channelId: string): Promise<unknown> };
    } | null;
    if (!client?.channels) throw new Error('discord gateway is not connected');
    const channel = await client.channels.fetch(discordLaneTargetChannelId(lane));
    if (
      !isRecord(channel) ||
      typeof channel.send !== 'function' ||
      typeof channel.id !== 'string' ||
      channel.guildId !== lane.guildId
    ) {
      throw new Error('discord channel is unavailable');
    }
    const send = channel.send as (payload: unknown) => Promise<SentMessageLike & FetchedMessage>;
    return { id: channel.id, send: (payload) => send.call(channel, payload) };
  }

  private assertFetchedChannelAdmitted(channel: unknown): void {
    if (!isRecord(channel) || !channel.guildId) return;
    const lane = discordLaneOfChannel(
      String(channel.guildId),
      String(channel.id ?? ''),
      channel as { type?: number; parentId?: string | null },
    );
    if (!lane || !isDiscordLaneEnabled(this.readChannelAccess(), lane)) {
      throw new Error('discord channel is not enabled');
    }
  }

  describeLane(userId: string): string | null {
    const lane = decodeDiscordLaneUserId(userId);
    if (!lane) return null;
    const client = this.gateway.client as unknown as {
      guilds?: { cache?: { get(id: string): { name?: string } | undefined } };
      channels?: { cache?: { get(id: string): { name?: string } | undefined } };
    } | null;
    const guild = client?.guilds?.cache?.get(lane.guildId)?.name;
    const channel = client?.channels?.cache?.get(lane.channelId)?.name;
    if (!guild || !channel) return null;
    const thread = lane.threadId ? client?.channels?.cache?.get(lane.threadId)?.name : undefined;
    return `${guild} #${channel}${thread ? ` › ${thread}` : ''}`;
  }

  private rememberMessage(encodedMessageId: string, message: FetchedMessage, assertCurrent: () => void): void {
    if (typeof message?.edit !== 'function') return;
    this.messageCache.delete(encodedMessageId);
    this.messageCache.set(encodedMessageId, { message, assertCurrent });
    while (this.messageCache.size > MESSAGE_CACHE_CAPACITY) {
      const oldest = this.messageCache.keys().next().value;
      if (oldest === undefined) break;
      this.messageCache.delete(oldest);
    }
  }

  private async fetchChannel(channelId: string): Promise<{
    messages: { fetch(messageId: string): Promise<FetchedMessage> };
  }> {
    const client = this.gateway.client as unknown as {
      channels?: { fetch(channelId: string): Promise<unknown> };
    } | null;
    const channel = await client?.channels?.fetch(channelId);
    if (!isRecord(channel) || !isRecord(channel.messages)) {
      throw new Error('discord channel does not support messages');
    }
    return channel as { messages: { fetch(messageId: string): Promise<FetchedMessage> } };
  }

  private async fetchMessage(messageId: string, opts: { cleanup?: boolean } = {}): Promise<Pick<FetchedMessage, 'edit' | 'delete'>> {
    const cached = this.messageCache.get(messageId);
    let message: FetchedMessage;
    let assertCurrent: () => void;
    if (cached) {
      message = cached.message;
      assertCurrent = cached.assertCurrent;
    } else {
      const identity = this.captureIdentityGuard();
      const { channelId, messageId: nativeMessageId } = decodeMessageId(messageId);
      const channel = await this.fetchChannel(channelId);
      assertCurrent = () => {
        identity();
        this.assertFetchedChannelAdmitted(channel);
      };
      if (!opts.cleanup) assertCurrent();
      message = await channel.messages.fetch(nativeMessageId);
    }
    if (opts.cleanup) return message;
    assertCurrent();
    return {
      edit: (payload) => { assertCurrent(); return message.edit(payload); },
      delete: () => message.delete(),
    };
  }

  private async uploadImages(messageId: string, absPaths: string[], assertCurrent?: () => void): Promise<void> {
    const { channelId } = decodeMessageId(messageId);
    const guard = assertCurrent ?? this.captureIdentityGuard();
    const client = this.gateway.client as unknown as {
      channels?: { fetch(channelId: string): Promise<unknown> };
    } | null;
    guard();
    const channel = await client?.channels?.fetch(channelId);
    const send = isRecord(channel) ? channel.send : null;
    if (typeof send !== 'function') return;
    guard();
    this.assertFetchedChannelAdmitted(channel);
    const files = absPaths.map((absPath) => ({
      attachment: absPath,
      name: path.basename(absPath),
    }));
    for (const batch of batchDiscordUploadFiles(files)) {
      guard();
      this.assertFetchedChannelAdmitted(channel);
      await send.call(channel, { files: batch });
    }
  }

  private async notifyExpiredInteraction(i: ButtonInteractionLike): Promise<void> {
    const interaction = i as ButtonInteractionLike & {
      followUp?: (payload: { content: string; ephemeral?: boolean }) => Promise<unknown>;
    };
    const configured = this.opts.expiredCardNotice;
    const notice = (typeof configured === 'function' ? configured() : configured) ?? defaultExpiredCardNotice();
    if (typeof interaction.followUp === 'function') {
      try {
        await interaction.followUp({ content: notice, ephemeral: true });
        return;
      } catch {
      }
    }

    try {
      const channel = await this.requireDmChannel(i.user.id);
      await channel.send(notice);
    } catch {
    }
  }

  private resolveImageFiles(imageUrls: string[]): DiscordFilePayload[] {
    if (!this.opts.resolveImageUrl) return [];

    const files: DiscordFilePayload[] = [];
    for (const url of imageUrls) {
      try {
        const absPath = this.opts.resolveImageUrl(url);
        files.push({ attachment: absPath, name: path.basename(absPath) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`discord markdown image resolve failed: ${msg}`);
      }
    }
    return files;
  }
}

export function createDiscordIM(host: IMHost, opts?: DiscordIMOptions): DiscordIM {
  return new DiscordIM(host, opts);
}

async function downloadUrl(url: string, requestAttachment?: DiscordIMOptions['requestAttachment']): Promise<Uint8Array> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, DISCORD_ATTACHMENT_DOWNLOAD_TIMEOUT_MS);

  let guarded: Awaited<ReturnType<NonNullable<DiscordIMOptions['requestAttachment']>>> | undefined;
  try {
    guarded = await requestAttachment?.(url, controller.signal);
    const response = guarded?.response ?? await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`download failed: ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`download timed out after ${DISCORD_ATTACHMENT_DOWNLOAD_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    await guarded?.release();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneCardSpec(spec: InteractiveCardSpec): InteractiveCardSpec {
  return {
    ...spec,
    buttons: spec.buttons.map((button) => ({
      ...button,
      ...(button.payload ? { payload: { ...button.payload } } : {}),
    })),
  };
}

function dmMessageQueueKey(m: MessageLike): string {
  return `${m.author.id}:${m.channelId ?? m.channel?.id ?? ''}`;
}

function batchDiscordUploadFiles(files: DiscordFilePayload[]): DiscordFilePayload[][] {
  const batches: DiscordFilePayload[][] = [];
  let current: DiscordFilePayload[] = [];
  let currentBytes = 0;

  for (const file of files) {
    const fileBytes = getUploadFileSize(file);
    if (fileBytes >= DISCORD_CREATE_MESSAGE_MAX_BYTES) {
      throw new Error(`discord upload file too large for a single request: ${file.name}`);
    }

    if (
      current.length > 0 &&
      (current.length >= DISCORD_MAX_FILES_PER_MESSAGE ||
        currentBytes + fileBytes > DISCORD_UPLOAD_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(file);
    currentBytes += fileBytes;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

function getUploadFileSize(file: DiscordFilePayload): number {
  try {
    return fs.statSync(file.attachment).size;
  } catch {
    throw new Error(`discord upload file unavailable: ${file.name}`);
  }
}

function isPayloadTooLarge(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown; code?: unknown }).status;
    const code = (error as { status?: unknown; code?: unknown }).code;
    if (status === 413 || code === 413 || code === 40005 || code === 'RequestEntityTooLarge') return true;
  }
  return error instanceof Error && /413|payload too large/i.test(error.message);
}
