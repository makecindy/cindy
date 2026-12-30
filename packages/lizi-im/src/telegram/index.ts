import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MEDIA_MIME, mediaDisplayName, telegramKind } from '../media.js';
import { telegramMediaFields } from '../telegramMedia.js';
import { BaseIM } from '../BaseIM.js';
import { ConnectionBackoff, ConnectionRetry } from '../connectionRetry.js';
import type { ChannelIM } from '../channelIM.js';
import type {
  IMAttachment,
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMSecretReadResult,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from '../types.js';
import {
  createTelegramApiClient,
  fetchTelegramDownload,
  TelegramApiError,
  type TelegramApiClient,
  type TgChatMemberUpdated,
  type TgFile,
  type TgMessage,
  type TgUpdate,
  type TgUser,
} from './api.js';
import { chunkTelegramPlainText, chunkTelegramSource, TELEGRAM_MESSAGE_LIMIT } from './chunk.js';
import { decodeLaneUserId, decodeMessageId, encodeLaneUserId, encodeMessageId } from './codec.js';
import {
  buildCardPayload,
  buildCompleteCommand,
  hasLiveCallbackToken,
  parseCallbackQuery,
} from './components.js';
import {
  collectGroupHistoryMedia,
  expectedAttachmentKind,
  fetchTelegramFileBytes,
  detectGroupTrigger,
  displayNameOf,
  groupWindowEntryOf,
  hasDownloadableMedia,
  isForwardedMessage,
  laneThreadIdOf,
  normalizeMessage,
  type TelegramGroupWindowEntry,
} from './inbound.js';
import { removeTelegramSecret, TelegramGroupAdmission, TelegramGroupAdmissionStorageError } from './groupAdmission.js';
import { markdownToTelegramHtml, stripTelegramHtmlTags } from './markdown.js';
import { TELEGRAM_PERSONAL_CAPABILITIES } from './presentationCapabilities.js';
import {
  callWithTelegramRateLimitRetry,
  editTelegramHtmlWithFallback,
  isTelegramBadRequest,
  isTelegramMessageNotModified,
  sendTelegramHtmlWithFallback,
} from './outboundPolicy.js';
import {
  EXPRESSIVE_DONE_POOL,
  EXPRESSIVE_ERROR_POOL,
  PROCESSING_REACTION_POOL,
  pickExpressiveReaction,
} from './reactionPool.js';
import { startTelegramStreaming } from './streamingText.js';
import { tt } from '../transportText.js';
import { COMPLETE_COMMAND_FILENAME } from '../verbatim.js';

const TOKEN_SECRET_KEY = 'telegram-bot-token';
const OWNER_USER_ID_SECRET_KEY = 'telegram-owner-user-id';
const GROUP_ADMISSION_SECRET_KEY = 'telegram-group-admission-v1';

const LEGACY_RUNTIME_ACTIVE_SECRET_KEY = 'telegram-bot-runtime-active';
const UPDATES_OFFSET_SECRET_KEY = 'telegram-updates-offset';
const OFFLINE_SECRET_KEY = 'telegram-bot-offline';

const POLL_TIMEOUT_SEC = 50;
const CONNECT_HANDSHAKE_TIMEOUT_MS = 15_000;
const PENDING_UPDATE_REPOLL_MS = 150;
const ALBUM_SETTLE_MS = 1_000;
const FORWARD_BURST_SETTLE_MS = 600;
const FORWARD_BURST_MAX_MESSAGES = 6;
const FORWARD_BATCH_PAIR_MAX_GAP_SEC = 5;
const MERGED_SIBLINGS_CACHE_MAX = 64;
const GROUP_MEDIA_POOL_MAX = 200;
const GROUP_MEDIA_POOL_TTL_MS = 24 * 60 * 60 * 1_000;
const STALE_MESSAGE_MS = 60 * 60 * 1_000;
const POLL_CONFLICT_RETRY_MS = 30_000;
const MAX_OUTBOUND_FILE_BYTES = 50 * 1024 * 1024;
const MAX_BOT_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const BOT_DOWNLOAD_TIMEOUT_MS = 60_000;
const OWNER_NOTICE_TIMEOUT_MS = 4_500;
const TYPING_REFRESH_MS = TELEGRAM_PERSONAL_CAPABILITIES.typingKeepaliveMs;
const TYPING_LOOP_MAX_MS = TELEGRAM_PERSONAL_CAPABILITIES.typingKeepaliveMaxMs;
const LINK_PREVIEW_OPTIONS = {
  is_disabled: TELEGRAM_PERSONAL_CAPABILITIES.linkPreviewDisabled,
} as const;
const secretWriteFailedReason = (): string =>
  tt('imBot.text.transport.common.secretWriteFailed', '无法安全保存凭证(系统安全存储不可用)');
const defaultExpiredCardNotice = (): string =>
  tt('imBot.text.transport.common.cardExpired', '卡片已过期');

const STRANGER_NOTICE_COOLDOWN_MS = 60_000;
const DEFAULT_STRANGER_NOTICE =
  '👋 我是个人 Cindy 助理，目前只响应已绑定用户的消息。\nI am a personal Cindy assistant and only respond to my bound user.';

const DEFAULT_OWNER_NOTICES = {
  linked: '✅ All linked. Just send a message when you are ready.',
  disconnected: '🔌 Unlinked. Link again whenever you need me.',
} as const;

type OwnerNoticePhase = keyof typeof DEFAULT_OWNER_NOTICES;
type MessageHandler = (e: IMMessageEvent) => void;
type CardActionHandler = (e: IMCardActionEvent) => void;
type StatusHandler = (s: IMStatus) => void;
type GroupWindowHandler = (entry: TelegramGroupWindowEntry) => void;

interface ReplyTarget {
  readonly userId: string;
  readonly messageId: string;
  spent: boolean;
}

type LeasedReplyTarget = { params: TelegramReplyParams; lease: ReplyTarget | null };

interface StreamRoundIdentity {
  generation: number;
  api: TelegramApiClient | null;
  ownerUserId: string;
  replyTarget: ReplyTarget | null;
}

type TelegramReplyParams =
  | { reply_parameters: { message_id: number; allow_sending_without_reply: true } }
  | Record<string, never>;

function nativeMessageIdForChat(expectedChatId: string, value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  try {
    const decoded = decodeMessageId(trimmed);
    if (decoded.chatId !== expectedChatId) return null;
    return /^\d+$/.test(decoded.messageId) ? decoded.messageId : null;
  } catch {
    return null;
  }
}

function nativeMessageIdOf(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  try {
    return decodeMessageId(trimmed).messageId;
  } catch {
    return null;
  }
}

function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = path.basename(name).replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 180);
  return cleaned === '.' || cleaned === '..' ? '' : cleaned;
}

function isChatMemberPresent(status: TgChatMemberUpdated['new_chat_member']['status']): boolean {
  return status === 'member' || status === 'administrator' || status === 'creator' || status === 'restricted';
}

function replyParamsFor(targetId: string | null | undefined): TelegramReplyParams {
  if (!targetId) return {};
  return { reply_parameters: { message_id: Number(targetId), allow_sending_without_reply: true } };
}

function hasNewerTrigger(queue: Array<{ id: string }>, current: string): boolean {
  const currentId = Number(current);
  if (!Number.isFinite(currentId)) return true;
  return queue.some((entry) => Number(entry.id) > currentId);
}

function sourceMessageIdIn(chatId: string, encoded: string | undefined): string | null {
  if (encoded === undefined) return null;
  try {
    const decoded = decodeMessageId(encoded);
    return decoded.chatId === chatId ? decoded.messageId : null;
  } catch {
    return null;
  }
}

interface PendingAlbum {
  messages: TgMessage[];
  timer: ReturnType<typeof setTimeout> | null;
  firstUpdateId: number;
  chatId: string;
  done: Promise<void>;
  resolveDone: () => void;
  settled: boolean;
}

interface PendingForwardBurst extends PendingAlbum {
  senderKey: string;
}

interface PairedForwardedSibling {
  message: TgMessage;
  updateId: number;
}

function isCommandText(m: TgMessage): boolean {
  const trimmed = (m.text ?? m.caption ?? '').trimStart();
  return trimmed.startsWith('/') || trimmed.startsWith('!');
}

function isStandaloneForwardedMedia(m: TgMessage): boolean {
  return (
    isForwardedMessage(m) &&
    hasDownloadableMedia(m) &&
    !m.media_group_id &&
    m.has_protected_content !== true
  );
}

function isCommentEligibleForForwardPairing(m: TgMessage): boolean {
  return (
    typeof m.text === 'string' &&
    m.text.trim().length > 0 &&
    !isCommandText(m) &&
    !m.media_group_id &&
    !hasDownloadableMedia(m) &&
    !isForwardedMessage(m) &&
    !m.reply_to_message &&
    !m.external_reply &&
    m.has_protected_content !== true
  );
}

export interface TelegramBehaviorConfig {
  emojiReactions: 'off' | 'minimal' | 'expressive';
  replyQuoteGroup: 'off' | 'first' | 'all';
  replyQuoteDm: 'off' | 'first';
  groupActivation?: Record<string, 'mention' | 'always'>;
}

export const TELEGRAM_DEFAULT_BEHAVIOR: TelegramBehaviorConfig = {
  emojiReactions: 'minimal',
  replyQuoteGroup: 'first',
  replyQuoteDm: 'off',
};

export interface TelegramIMOptions {
  resolveImageUrl?: (url: string) => string;
  expiredCardNotice?: string | (() => string);
  ownerNoticeText?:
    | Partial<Record<OwnerNoticePhase, string>>
    | ((phase: OwnerNoticePhase) => string);
  strangerNotice?: string;
  commandMenu?: ReadonlyArray<{ command: string; description: string }>;
  apiFactory?: (token: string) => TelegramApiClient;
  behavior?: () => TelegramBehaviorConfig;
  secretKeyPrefix?: string;
  ipc?: boolean;
  forwardBurstSettleMs?: number;
}

export const TELEGRAM_OUTBOUND_MEDIA: Record<
  TelegramOutboundMediaKind,
  { method: string; field: string }
> = {
  photo: { method: 'sendPhoto', field: 'photo' },
  document: { method: 'sendDocument', field: 'document' },
  video: { method: 'sendVideo', field: 'video' },
  audio: { method: 'sendAudio', field: 'audio' },
  voice: { method: 'sendVoice', field: 'voice' },
  animation: { method: 'sendAnimation', field: 'animation' },
  sticker: { method: 'sendSticker', field: 'sticker' },
  video_note: { method: 'sendVideoNote', field: 'video_note' },
};

export type TelegramOutboundMediaKind =
  | 'photo'
  | 'document'
  | 'video'
  | 'audio'
  | 'voice'
  | 'animation'
  | 'sticker'
  | 'video_note';

export interface TelegramOutboundMedia {
  kind: TelegramOutboundMediaKind;
  assertCurrent?: () => void;
  absPath?: string;
  expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
  url?: string;
  fileId?: string;
  caption?: string;
  replyToMessageId?: string;
  disableNotification?: boolean;
}

function ensureSafeDownloadDir(
  destDir: string,
  allowedRootDir?: string,
): { dirPath: string; dev: bigint; ino: bigint } {
  if (allowedRootDir) {
    const rootReal = fs.realpathSync(allowedRootDir);
    const resolvedDest = path.resolve(destDir);
    const withinRel = (base: string): string | null => {
      const r = path.relative(base, resolvedDest);
      return r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r) ? null : r;
    };
    const rel = withinRel(rootReal) ?? withinRel(path.resolve(allowedRootDir));
    if (rel === null) {
      throw new Error('PERMISSION_DENIED');
    }
    let current = rootReal;
    for (const part of rel ? rel.split(path.sep) : []) {
      current = path.join(current, part);
      try {
        const st = fs.lstatSync(current, { bigint: true });
        if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('PERMISSION_DENIED');
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
        try {
          fs.mkdirSync(current);
        } catch (mkErr) {
          if ((mkErr as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw mkErr;
          const st = fs.lstatSync(current, { bigint: true });
          if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('PERMISSION_DENIED');
        }
      }
    }
    const dirLstat = fs.lstatSync(current, { bigint: true });
    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) throw new Error('PERMISSION_DENIED');
    const dirReal = fs.realpathSync(current);
    const realRel = path.relative(rootReal, dirReal);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new Error('PERMISSION_DENIED');
    }
    return { dirPath: dirReal, dev: dirLstat.dev, ino: dirLstat.ino };
  }
  fs.mkdirSync(destDir, { recursive: true });
  const dirLstat = fs.lstatSync(destDir, { bigint: true });
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) throw new Error('PERMISSION_DENIED');
  return { dirPath: destDir, dev: dirLstat.dev, ino: dirLstat.ino };
}

async function readVerifiedLocalMediaBytes(
  absPath: string,
  expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint },
): Promise<Buffer<ArrayBuffer>> {
  const target = expectedFileIdentity ? expectedFileIdentity.realPath : await fs.promises.realpath(absPath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.promises.open(target, flags);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error('FILE_ACCESS_DENIED');
    if (expectedFileIdentity) {
      if (
        stat.dev !== expectedFileIdentity.dev
        || stat.ino !== expectedFileIdentity.ino
        || (await fs.promises.realpath(target)) !== expectedFileIdentity.realPath
      ) {
        throw new Error('FILE_ACCESS_DENIED');
      }
    }
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size === 0) throw new Error('EMPTY');
    if (size > MAX_OUTBOUND_FILE_BYTES) throw new Error('TOO_LARGE');
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('FILE_READ_FAILED');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function uploadLocalMedia(
  api: TelegramApiClient,
  form: FormData,
  absPath: string,
  name: string,
  requestedKind: TelegramOutboundMediaKind | 'auto',
  assertCurrent?: () => void,
  expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint },
): Promise<TgMessage> {
  const bytes = await readVerifiedLocalMediaBytes(absPath, expectedFileIdentity);
  if (!bytes.length || bytes.length > MAX_OUTBOUND_FILE_BYTES) throw new Error('INVALID_FILE_SIZE');
  const mime = MEDIA_MIME[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream';
  const kind = requestedKind === 'auto' ? telegramKind(mime, bytes)
    : requestedKind === 'photo' && mime === 'image/gif' ? 'animation' : requestedKind;
  const photo = kind === 'photo' && bytes.length <= 10 * 1024 * 1024;
  const spec = TELEGRAM_OUTBOUND_MEDIA[kind === 'photo' && !photo ? 'document' : kind];
  const mp4 = kind === 'video' && path.extname(absPath).toLowerCase() === '.mp4';
  const fields = telegramMediaFields(kind, bytes);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const file = new Blob([new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)], { type: mime });
  form.set(spec.field, file, name);
  assertCurrent?.();
  try {
    return await api.callForm<TgMessage>(spec.method, form);
  } catch (err) {
    if (!(err instanceof TelegramApiError) || err.errorCode !== 400) throw err;
    const rejectedVideo = mp4 && /VIDEO_CONTENT_TYPE_INVALID|VIDEO_FILE_INVALID|failed to process (?:the )?video/i.test(err.message);
    const rejectedPhoto = photo && /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_EXT_INVALID|PHOTO_TOO_BIG/i.test(err.message);
    const rejectedMedia = (kind === 'animation' || kind === 'audio' || kind === 'voice') &&
      /(?:ANIMATION|AUDIO|VOICE|VIDEO|MEDIA)_(?:CONTENT_TYPE_INVALID|FILE_INVALID|INVALID)|failed to process (?:the )?(?:animation|audio|voice|video)/i.test(err.message);
    if (!rejectedVideo && !rejectedPhoto && !rejectedMedia) throw err;
    for (const key of Object.keys(fields)) form.delete(key);
    assertCurrent?.();
    form.delete(spec.field);
    form.set('document', file, name);
    return api.callForm<TgMessage>('sendDocument', form);
  }
}

export interface TelegramConfigState {
  status: IMStatus;
  ownerUserId: string | null;
  botUsername: string | null;
  saveErrorStatus?: IMStatus;
  saveTimedOut?: boolean;
}

type RateLimitHandling = 'wait' | 'throw';

export class TelegramIM extends BaseIM implements ChannelIM {
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly cardActionHandlers = new Set<CardActionHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly groupWindowHandlers = new Set<GroupWindowHandler>();

  private status: IMStatus = { kind: 'idle' };
  private api: TelegramApiClient | null = null;
  private botId = 0;
  private botUsername = '';
  private botDisplayName = '';
  private ownerUserId = '';
  private configVersion = 0;
  private groupAdmissionState?: { identity: string; admission: TelegramGroupAdmission };

  private groupAdmission(): TelegramGroupAdmission {
    const identity = `${this.botId}:${this.ownerUserId}`;
    if (this.groupAdmissionState?.identity !== identity) {
      this.groupAdmissionState = {
        identity,
        admission: new TelegramGroupAdmission(
          this.host.secrets, this.secretKey(GROUP_ADMISSION_SECRET_KEY), identity, this.ownerUserId,
        ),
      };
    }
    return this.groupAdmissionState.admission;
  }

  private async requestGroupAdmission(chat: import('./api.js').TgChat): Promise<void> {
    const generation = this.configVersion;
    const api = this.api;
    if (api) await this.groupAdmission().request(chat, api,
      () => !this.disposing && generation === this.configVersion, this.outboundAbortSignal());
  }

  private pollAbort: AbortController | null = null;
  private lifetimeAbort = new AbortController();
  private pollLoop: Promise<void> | null = null;
  private readonly connectionRetry = new ConnectionRetry();
  private disposing = false;
  private richSendDisabled = false;
  private readonly ownOutboundMessageIds = new Set<string>();
  private readonly pendingAlbums = new Map<string, PendingAlbum>();
  private readonly albumsInFlight = new Set<PendingAlbum>();
  private readonly pendingForwardBursts = new Map<string, PendingForwardBurst>();
  private readonly forwardBurstsInFlight = new Set<PendingForwardBurst>();
  private readonly mergedSiblingIdsByTrigger = new Map<string, Set<number>>();
  private lastSeenOffset = 0;
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly inflightUpdates = new Map<symbol, { updateId: number; generation: number }>();
  private pollRequestAbort: AbortController | null = null;
  private readonly pendingReplyTargets = new Map<string, Array<{ id: string; at: number }>>();
  private readonly turnReplyTargets = new Map<string, ReplyTarget>();
  private readonly activeStreamRounds = new Map<string, number>();
  private readonly outboundTurns = new Map<string, { userId: string; replyTarget: ReplyTarget | null }>();
  private readonly activeOutboundTurns = new Map<string, number>();
  private readonly groupMediaPool = new Map<string, TgMessage>();
  private readonly questionRespondents = new Map<string, { respondent: string; closed: boolean }>();
  private readonly strangerNoticeAt = new Map<string, number>();
  private readonly ambientTriggerIds = new Set<string>();
  private readonly typingLoops = new Map<
    string,
    { timer: ReturnType<typeof setInterval>; startedAt: number }
  >();

  constructor(
    host: IMHost,
    private readonly opts: TelegramIMOptions = {},
  ) {
    super('telegram', host);
  }

  private secretKey(base: string): string {
    return `${this.opts.secretKeyPrefix ?? ''}${base}`;
  }

  hasSavedConfiguration(): boolean {
    if (!this.host.secrets.isAvailable()) return false;
    return Boolean(this.host.secrets.read(this.secretKey(TOKEN_SECRET_KEY))?.trim()
      && this.host.secrets.read(this.secretKey(OWNER_USER_ID_SECRET_KEY))?.trim());
  }

  async init(): Promise<void> {
    this.groupAdmissionState = undefined;
    this.disposing = false;
    this.resetLifetimeAbort();
    const tokenResult = this.secretReadResult(this.secretKey(TOKEN_SECRET_KEY));
    if (tokenResult.kind === 'error') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return;
    }
    const token = tokenResult.kind === 'value' ? tokenResult.value.trim() : '';
    this.ownerUserId = this.host.secrets.read(this.secretKey(OWNER_USER_ID_SECRET_KEY))?.trim() ?? '';
    if (!token) {
      this.setStatus({ kind: 'idle' });
      return;
    }
    const offlineFlagState = this.offlineFlagState();
    if (offlineFlagState === 'unknown') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return;
    }
    if (offlineFlagState === 'set') {
      this.botId = botIdFromToken(token);
      this.botUsername = '';
      this.botDisplayName = '';
      this.setStatus({ kind: 'offline', appId: this.botContextId });
      return;
    }
    await this.connect(token);
  }

  async goOffline(_expectedAppId?: string, check?: () => void): Promise<void> {
    check?.();
    if (!this.host.secrets.isAvailable()) {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return;
    }
    const tokenResult = this.secretReadResult(this.secretKey(TOKEN_SECRET_KEY));
    if (tokenResult.kind === 'error') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return;
    }
    const token = tokenResult.kind === 'value' ? tokenResult.value.trim() : '';
    if (!token) {
      this.setStatus({ kind: 'idle' });
      return;
    }
    if (!this.host.secrets.write(this.secretKey(OFFLINE_SECRET_KEY), '1')) {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return;
    }
    this.configVersion += 1;
    this.questionRespondents.clear();
    this.clearAllTypingLoops();
    this.pendingReplyTargets.clear();
    this.turnReplyTargets.clear();
    this.clearOutboundTurns();
    this.groupMediaPool.clear();
    this.mergedSiblingIdsByTrigger.clear();
    await this.stopPolling();
    check?.();
    if (!this.botId) this.botId = botIdFromToken(token);
    this.setStatus({ kind: 'offline', appId: this.botContextId });
  }

  async goOnline(check?: () => void): Promise<boolean> {
    check?.();
    const tokenResult = this.secretReadResult(this.secretKey(TOKEN_SECRET_KEY));
    if (tokenResult.kind === 'error') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return false;
    }
    const token = tokenResult.kind === 'value' ? tokenResult.value.trim() : '';
    this.host.secrets.remove(this.secretKey(OFFLINE_SECRET_KEY));
    if (this.offlineFlagState() !== 'absent') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return false;
    }
    if (!token) {
      this.setStatus({ kind: 'idle' });
      return false;
    }
    this.configVersion += 1;
    this.questionRespondents.clear();
    await this.stopPolling();
    check?.();
    return this.connect(token, true, check);
  }

  private secretReadResult(name: string): IMSecretReadResult {
    return this.host.secrets.readResult?.(name) ?? { kind: 'error' };
  }

  private offlineFlagState(): 'set' | 'absent' | 'unknown' {
    const result = this.secretReadResult(this.secretKey(OFFLINE_SECRET_KEY));
    if (result.kind === 'error') return 'unknown';
    return result.kind === 'missing' ? 'absent' : 'set';
  }

  async dispose(): Promise<void> {
    this.groupAdmissionState = undefined;
    this.disposing = true;
    this.lifetimeAbort.abort();
    this.configVersion += 1;
    this.questionRespondents.clear();
    this.clearAllTypingLoops();
    this.pendingReplyTargets.clear();
    this.turnReplyTargets.clear();
    this.clearOutboundTurns();
    this.groupMediaPool.clear();
    this.mergedSiblingIdsByTrigger.clear();
    await this.stopPolling();
    this.botId = 0;
    this.ownOutboundMessageIds.clear();
    this.botUsername = '';
    this.botDisplayName = '';
    this.setStatus({ kind: 'idle' });
  }

  getConfigState(saveErrorStatus?: IMStatus, saveTimedOut = false): TelegramConfigState {
    return {
      status: this.status,
      ownerUserId: this.ownerUserId || null,
      botUsername: this.botUsername || null,
      ...(saveErrorStatus ? { saveErrorStatus } : {}),
      ...(saveTimedOut ? { saveTimedOut: true } : {}),
    };
  }

  getOwnerUserId(): string {
    return this.ownerUserId;
  }

  async setConfig(payload: unknown, assertCommit?: () => void): Promise<TelegramConfigState> {
    const configResult = (saveErrorStatus?: IMStatus, saveTimedOut = false) =>
      this.getConfigState(saveErrorStatus, saveTimedOut);
    const config = isRecord(payload) ? payload : {};
    const token = typeof config.token === 'string' ? config.token.trim() : '';
    const ownerUserId =
      typeof config.ownerUserId === 'string' ? config.ownerUserId.trim() : '';
    if (!this.host.secrets.isAvailable()) {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return configResult();
    }

    const previousTokenResult = this.secretReadResult(this.secretKey(TOKEN_SECRET_KEY));
    const previousOwnerResult = this.secretReadResult(this.secretKey(OWNER_USER_ID_SECRET_KEY));
    if (previousTokenResult.kind === 'error' || previousOwnerResult.kind === 'error') {
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return configResult();
    }
    const previousToken =
      previousTokenResult.kind === 'value' ? previousTokenResult.value : null;
    const previousOwnerUserId =
      previousOwnerResult.kind === 'value' ? previousOwnerResult.value : null;
    const previousRuntimeOwnerUserId = this.ownerUserId;

    if (assertCommit) {
      return this.replaceGuardedBinding(token, ownerUserId, previousToken, assertCommit);
    }
    const tokenSaved = token ? this.host.secrets.write(this.secretKey(TOKEN_SECRET_KEY), token) : true;
    const ownerSaved = ownerUserId
      ? this.host.secrets.write(this.secretKey(OWNER_USER_ID_SECRET_KEY), ownerUserId)
      : true;
    if (!tokenSaved || !ownerSaved) {
      await this.rollbackConfigOrFailClosed(
        previousToken,
        previousOwnerUserId,
        previousRuntimeOwnerUserId,
      );
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return configResult();
    }

    const nextOwnerUserId = ownerUserId || this.ownerUserId;
    if (token) {
      this.configVersion += 1;
      this.questionRespondents.clear();
      await this.stopPolling();
      this.ownerUserId = nextOwnerUserId;
      this.host.secrets.remove(this.secretKey(OFFLINE_SECRET_KEY));
      if (this.offlineFlagState() !== 'absent') {
        await this.rollbackConfigOrFailClosed(
          previousToken,
          previousOwnerUserId,
          previousRuntimeOwnerUserId,
        );
        this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
        return configResult();
      }
      const outcome = await this.connectAttempt(token, false);
      if (outcome !== 'connected') {
        const failedStatus = this.status;
        const timedOut = outcome === 'timed-out' && !previousToken?.trim();
        const restored = await this.rollbackConfigOrFailClosed(
          previousToken,
          previousOwnerUserId,
          previousRuntimeOwnerUserId,
        );
        if (!restored) return configResult(this.status);
        const previous = previousToken?.trim();
        if (previous) {
          this.configVersion += 1;
          this.questionRespondents.clear();
          await this.connect(previous);
        }
        return configResult(failedStatus, timedOut);
      }
      const noticeConfigVersion = this.configVersion;
      await this.sendOwnerNoticeWithTimeout(
        nextOwnerUserId,
        'linked',
        OWNER_NOTICE_TIMEOUT_MS,
        () => this.configVersion === noticeConfigVersion && this.ownerUserId === nextOwnerUserId,
      );
    } else if (nextOwnerUserId !== this.ownerUserId) {
      this.configVersion += 1;
      this.questionRespondents.clear();
      this.ownerUserId = nextOwnerUserId;
    }
    return configResult();
  }

  private async replaceGuardedBinding(
    token: string, owner: string, previousToken: string | null, assertCommit: () => void,
  ): Promise<TelegramConfigState> {
    const storageFailure = () => {
      const status = { kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' } as const;
      if (!previousToken && this.status.kind !== 'offline') this.setStatus(status);
      return this.getConfigState(status);
    };

    assertCommit();
    const previousStatus = this.status;
    if (!previousToken) this.setStatus({ kind: 'connecting' });
    try {
      return await this.commitGuardedBinding(token, owner, previousToken, assertCommit, storageFailure);
    } catch (error) {
      if (!previousToken && this.status.kind === 'connecting') this.setStatus(previousStatus);
      throw error;
    }
  }

  private async commitGuardedBinding(
    token: string, owner: string, previousToken: string | null, assertCommit: () => void,
    storageFailure: () => TelegramConfigState,
  ): Promise<TelegramConfigState> {
    const candidate = await this.probeCredentials(token, assertCommit);
    assertCommit();
    if (!candidate.ok) {
      if (!previousToken) this.setStatus(candidate.status);
      return this.getConfigState(candidate.status, candidate.timedOut && !previousToken?.trim());
    }

    const commit = this.host.secrets.prepareTelegramBinding?.(token, owner);
    assertCommit();
    if (!commit) return storageFailure();
    const previousApi = this.api;
    if (previousApi) {
      this.configVersion += 1;
      this.questionRespondents.clear();
      await this.stopPolling();
    }

    let committed = false;
    try {
      assertCommit();
      committed = commit();
    } finally {
      if (!committed && previousApi && this.host.secrets.isAvailable()) {
        this.api = previousApi;
        this.startPolling(previousApi);
      }
    }
    if (!committed) return storageFailure();
    if (!previousApi) {
      this.configVersion += 1;
      this.questionRespondents.clear();
    }
    this.ownerUserId = owner;
    this.activateConnection(candidate.api, candidate.me);
    const generation = this.configVersion;
    void this.sendOwnerNoticeWithTimeout(owner, 'linked', OWNER_NOTICE_TIMEOUT_MS,
      () => this.configVersion === generation && this.ownerUserId === owner, assertCommit);
    return this.getConfigState();
  }

  async disconnect(check?: () => void): Promise<{ status: IMStatus }> {
    check?.();
    this.configVersion += 1;
    this.questionRespondents.clear();
    const disconnectedOwnerUserId = this.ownerUserId;
    if (!this.api) {
      const retainedToken = this.host.secrets.read(this.secretKey(TOKEN_SECRET_KEY))?.trim() ?? '';
      if (retainedToken) {
        this.api = (this.opts.apiFactory ?? createTelegramApiClient)(retainedToken);
      }
    }
    if (!this.groupAdmission().clear() || !this.removeDisconnectSecrets()) {
      await this.stopPolling();
      this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      return { status: this.status };
    }

    if (this.api && disconnectedOwnerUserId) {
      void this.api
        .call('deleteMyCommands', {
          scope: { type: 'chat', chat_id: Number(disconnectedOwnerUserId) },
        })
        .catch(() => {});
    }
    this.groupAdmissionState = undefined;
    this.ownerUserId = '';
    await this.sendOwnerNoticeWithTimeout(
      disconnectedOwnerUserId,
      'disconnected',
      OWNER_NOTICE_TIMEOUT_MS,
      () => !this.ownerUserId, check,
    );
    await this.stopPolling();
    check?.();
    this.setStatus({ kind: 'idle' });
    return { status: this.status };
  }

  registerIpc(): void {
    if (this.opts.ipc === false) return;

    this.host.ipc.handle('telegramBot:set-config', (payload) => this.setConfig(payload));

    this.host.ipc.handle('telegramBot:get-status', () => this.getConfigState());

    this.host.ipc.handle('telegramBot:set-online', async (payload) => {
      if (!isRecord(payload) || typeof payload.online !== 'boolean') {
        this.host.ipc.throwIpcError(
          'INVALID_PARAMS',
          'expected an object payload { online: boolean }',
        );
      }
      const { online } = payload;
      if (!this.host.secrets.isAvailable()) {
        this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
        return { status: this.status };
      }
      if (online) {
        await this.goOnline();
      } else {
        await this.goOffline();
      }
      return { status: this.status };
    });

    this.host.ipc.handle('telegramBot:disconnect', () => this.disconnect());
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

  onGroupWindowMessage(handler: GroupWindowHandler): () => void {
    this.groupWindowHandlers.add(handler);
    return () => this.groupWindowHandlers.delete(handler);
  }

  async sendText(
    userId: string,
    text: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string; replyToMessageId?: string },
  ): Promise<{ messageId: string }> {
    const explicit = this.explicitReplyTargetIn(userId, opts?.replyToMessageId);
    if (explicit !== undefined) return this.sendPlainChunked(userId, text, explicit);
    this.claimTurnReplyTargetIfIdle(userId);
    return this.sendPlainChunked(userId, text);
  }

  async sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string; replyToMessageId?: string },
  ): Promise<{ messageId: string }> {
    const explicit = this.explicitReplyTargetIn(userId, opts?.replyToMessageId);
    if (explicit === undefined) this.claimTurnReplyTargetIfIdle(userId);
    const chunks = chunkTelegramSource(markdown);
    let firstMessageId = '';
    const allImageUrls: string[] = [];
    for (const chunk of chunks) {
      const { imageUrls } = markdownToTelegramHtml(chunk);
      const reuseReplyTargetId =
        explicit === undefined ? undefined : firstMessageId === '' ? explicit : null;
      if (imageUrls.length === 0 && !this.richSendDisabled && chunk.trim()) {
        const richId = await this.sendRichFinal(userId, chunk, reuseReplyTargetId);
        if (richId) {
          if (!firstMessageId) firstMessageId = richId;
          continue;
        }
      }
      const { messageId, imageUrls: extracted } = await this.sendRenderedChunk(
        userId,
        chunk,
        reuseReplyTargetId,
      );
      if (!firstMessageId) firstMessageId = messageId;
      allImageUrls.push(...extracted);
    }
    if (allImageUrls.length > 0 && firstMessageId) {
      await this.uploadImages(firstMessageId, allImageUrls);
    }
    return { messageId: firstMessageId };
  }

  async sendOutboundMarkdown(
    userId: string,
    markdown: string,
    opts?: {
      replyToMessageId?: string;
      disableNotification?: boolean;
      assertCurrent?: () => void;
      format?: 'auto' | 'plain';
    },
  ): Promise<{
    messageId: string;
    messageIds: string[];
    renderedMode: 'rich_markdown' | 'html_fallback' | 'plain_text';
  }> {
    const assertLive = this.captureOutboundGuard(opts?.assertCurrent);
    const target = this.targetOf(userId);
    const chunks =
      opts?.format === 'plain' ? chunkTelegramPlainText(markdown) : chunkTelegramSource(markdown);
    const messageIds: string[] = [];
    const allImageUrls: string[] = [];
    const modes: Array<'rich_markdown' | 'html_fallback' | 'plain_text'> = [];
    const replyNativeId = opts?.replyToMessageId ? nativeMessageIdOf(opts.replyToMessageId) : null;
    const silentParams = opts?.disableNotification ? { disable_notification: true } : {};

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunk = chunks[idx]!;
      const replyParams = idx === 0 && replyNativeId ? replyParamsFor(replyNativeId) : {};
      let sent: TgMessage | null = null;
      let chunkMode: 'rich_markdown' | 'html_fallback' | 'plain_text' = 'plain_text';

      try {
        if (opts?.format === 'plain') {
          sent = await this.callSend<TgMessage>('sendMessage', {
            ...target,
            ...replyParams,
            ...silentParams,
            text: chunk || '…',
            link_preview_options: LINK_PREVIEW_OPTIONS,
          }, assertLive);
          chunkMode = 'plain_text';
        } else {
          const { html, imageUrls } = markdownToTelegramHtml(chunk);
          allImageUrls.push(...imageUrls);
          if (imageUrls.length === 0 && !this.richSendDisabled && chunk.trim()) {
            try {
              sent = await this.callSend<TgMessage>('sendRichMessage', {
                ...target,
                ...replyParams,
                ...silentParams,
                rich_message: { markdown: chunk },
              }, assertLive);
              chunkMode = 'rich_markdown';
            } catch (err) {
              if (err instanceof TelegramApiError && err.errorCode >= 400 && err.errorCode < 500) {
                if (err.errorCode === 404) this.richSendDisabled = true;
              } else {
                throw err;
              }
            }
          }
          if (!sent) {
            try {
              sent = await this.callSend<TgMessage>('sendMessage', {
                ...target,
                ...replyParams,
                ...silentParams,
                text: html || '…',
                parse_mode: 'HTML',
                link_preview_options: LINK_PREVIEW_OPTIONS,
              }, assertLive);
              chunkMode = 'html_fallback';
            } catch (err) {
              if (!isTelegramBadRequest(err)) throw err;
              sent = await this.callSend<TgMessage>('sendMessage', {
                ...target,
                ...replyParams,
                ...silentParams,
                text: chunk || '…',
                link_preview_options: LINK_PREVIEW_OPTIONS,
              }, assertLive);
              chunkMode = 'plain_text';
            }
          }
        }
      } catch (err) {
        if (messageIds.length > 0) {
          throw Object.assign(
            new Error('Telegram message delivery was partially interrupted; check the chat before retrying.'),
            { code: 'DELIVERY_UNKNOWN', cause: err },
          );
        }
        throw err;
      }

      if (idx < chunks.length - 1) {
        assertLive();
        this.recordOwnEcho(userId, chunk, sent);
      } else {
        let canEcho = true;
        try {
          assertLive();
        } catch {
          canEcho = false;
        }
        if (canEcho) this.recordOwnEcho(userId, chunk, sent);
      }
      messageIds.push(encodeMessageId(String(sent.chat.id), String(sent.message_id)));
      modes.push(chunkMode);
    }

    if (allImageUrls.length > 0 && messageIds[0]) {
      try {
        await this.uploadImages(messageIds[0], allImageUrls, assertLive);
      } catch (err) {
        throw Object.assign(
          new Error('Telegram message delivery was partially interrupted; check the chat before retrying.'),
          { code: 'DELIVERY_UNKNOWN', cause: err },
        );
      }
    }

    const renderedMode: 'rich_markdown' | 'html_fallback' | 'plain_text' =
      modes.every((m) => m === 'rich_markdown')
        ? 'rich_markdown'
        : modes.every((m) => m === 'plain_text')
          ? 'plain_text'
          : 'html_fallback';

    return {
      messageId: messageIds[0] ?? '',
      messageIds,
      renderedMode,
    };
  }

  async editOutboundMessage(
    chatId: string,
    messageId: string,
    text: string,
    opts?: { format?: 'auto' | 'plain'; assertCurrent?: () => void },
  ): Promise<{ renderedMode: 'html_fallback' | 'plain_text' }> {
    const nativeId = nativeMessageIdForChat(chatId, messageId);
    if (!nativeId) throw new Error('INVALID_MESSAGE_ID');
    const assertLive = this.captureOutboundGuard(opts?.assertCurrent);
    if (opts?.format === 'plain') {
      if (text.length > TELEGRAM_MESSAGE_LIMIT) {
        throw Object.assign(
          new Error(`Edited Telegram message exceeds ${TELEGRAM_MESSAGE_LIMIT} characters.`),
          { code: 'MESSAGE_TOO_LONG' },
        );
      }
      try {
        await this.callSend('editMessageText', {
          chat_id: chatId,
          message_id: Number(nativeId),
          text: text || '…',
          link_preview_options: LINK_PREVIEW_OPTIONS,
        }, assertLive);
      } catch (err) {
        if (!isTelegramMessageNotModified(err)) throw err;
      }
      return { renderedMode: 'plain_text' };
    }
    const { html } = markdownToTelegramHtml(text);
    try {
      await this.callSend('editMessageText', {
        chat_id: chatId,
        message_id: Number(nativeId),
        text: html || '…',
        parse_mode: 'HTML',
        link_preview_options: LINK_PREVIEW_OPTIONS,
      }, assertLive);
      return { renderedMode: 'html_fallback' };
    } catch (err) {
      if (isTelegramMessageNotModified(err)) return { renderedMode: 'html_fallback' };
      if (!isTelegramBadRequest(err)) throw err;
      try {
        await this.callSend('editMessageText', {
          chat_id: chatId,
          message_id: Number(nativeId),
          text: stripTelegramHtmlTags(html) || text || '…',
          link_preview_options: LINK_PREVIEW_OPTIONS,
        }, assertLive);
      } catch (fallbackErr) {
        if (!isTelegramMessageNotModified(fallbackErr)) throw fallbackErr;
      }
      return { renderedMode: 'plain_text' };
    }
  }

  async deleteOutboundMessage(chatId: string, messageId: string, assertCurrent?: () => void): Promise<void> {
    const nativeId = nativeMessageIdForChat(chatId, messageId);
    if (!nativeId) throw new Error('INVALID_MESSAGE_ID');
    await this.callSend('deleteMessage', {
      chat_id: chatId,
      message_id: Number(nativeId),
    }, assertCurrent);
  }

  async setOutboundReaction(
    chatId: string,
    messageId: string,
    emoji: string | null,
    assertCurrent?: () => void,
  ): Promise<void> {
    const nativeId = nativeMessageIdForChat(chatId, messageId);
    if (!nativeId) throw new Error('INVALID_MESSAGE_ID');
    await this.callSend('setMessageReaction', {
      chat_id: chatId,
      message_id: Number(nativeId),
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    }, assertCurrent);
  }

  async pinOutboundMessage(
    chatId: string,
    messageId: string,
    unpin = false,
    disableNotification = false,
    assertCurrent?: () => void,
  ): Promise<void> {
    const nativeId = nativeMessageIdForChat(chatId, messageId);
    if (!nativeId) throw new Error('INVALID_MESSAGE_ID');
    if (unpin) {
      await this.callSend('unpinChatMessage', {
        chat_id: chatId,
        message_id: Number(nativeId),
      }, assertCurrent);
      return;
    }
    await this.callSend('pinChatMessage', {
      chat_id: chatId,
      message_id: Number(nativeId),
      ...(disableNotification ? { disable_notification: true } : {}),
    }, assertCurrent);
  }

  async sendOutboundPoll(
    userId: string,
    opts: {
      question: string;
      options: string[];
      allowsMultipleAnswers?: boolean;
      isAnonymous?: boolean;
      disableNotification?: boolean;
      replyToMessageId?: string;
      assertCurrent?: () => void;
    },
  ): Promise<{ messageId: string; pollId?: string }> {
    const assertLive = this.captureOutboundGuard(opts.assertCurrent);
    const target = this.targetOf(userId);
    const replyNativeId = opts.replyToMessageId ? nativeMessageIdOf(opts.replyToMessageId) : null;
    const reply = replyNativeId ? replyParamsFor(replyNativeId) : {};
    const sent = await this.callSend<TgMessage & { poll?: { id?: string } }>('sendPoll', {
      ...target,
      ...reply,
      ...(opts.disableNotification ? { disable_notification: true } : {}),
      question: opts.question,
      options: opts.options.map((text) => ({ text })),
      ...(opts.allowsMultipleAnswers !== undefined
        ? { allows_multiple_answers: opts.allowsMultipleAnswers }
        : {}),
      ...(opts.isAnonymous !== undefined ? { is_anonymous: opts.isAnonymous } : {}),
    }, assertLive);
    let canEcho = true;
    try {
      assertLive();
    } catch {
      canEcho = false;
    }
    if (canEcho) this.recordOwnEcho(userId, `[Poll] ${opts.question}`, sent);
    return {
      messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)),
      ...(sent.poll?.id ? { pollId: String(sent.poll.id) } : {}),
    };
  }

  isKnownOwnMessage(chatId: string, messageId: string): boolean {
    if (!this.botId) return false;
    const nativeId = nativeMessageIdForChat(chatId, messageId);
    if (!nativeId) return false;
    return this.ownOutboundMessageIds.has(`${this.botId}:${chatId}|${nativeId}`);
  }

  private trackOwnMessageId(chatId: string, nativeMessageId: string): void {
    if (!this.botId || !chatId || !nativeMessageId) return;
    const key = `${this.botId}:${chatId}|${nativeMessageId}`;
    this.ownOutboundMessageIds.delete(key);
    this.ownOutboundMessageIds.add(key);
    while (this.ownOutboundMessageIds.size > 2000) {
      const oldest = this.ownOutboundMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.ownOutboundMessageIds.delete(oldest);
    }
  }

  routesOwnerDmCard(userId: string): boolean {
    return Boolean(this.ownerUserId && decodeLaneUserId(userId));
  }

  async sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: {
      threadTs?: string;
      deliverToOwnerDm?: boolean;
      ownerDmNote?: string;
      ownerDmSourceMessageId?: string;
      questionRespondentId?: string;
    },
  ): Promise<{ messageId: string }> {
    const questionGeneration = this.configVersion;
    const groupLane =
      opts?.deliverToOwnerDm === true && this.ownerUserId ? decodeLaneUserId(userId) : null;
    if (groupLane) {
      const link = groupMessageLink(
        groupLane.chatId,
        sourceMessageIdIn(groupLane.chatId, opts?.ownerDmSourceMessageId),
      );
      this.stopTypingLoopsForChat(groupLane.chatId);
      const notice = [opts?.ownerDmNote, link].filter((line) => line).join('\n');
      const ownerSpec = {
        ...spec,
        body: notice.length > 0 ? `${notice}\n\n${spec.body}` : spec.body,
      };
      const ownerUserId = this.ownerUserId;
      const { assertLive, completeId } = await this.sendCompleteCommand({ chat_id: ownerUserId }, ownerSpec);
      const { html, replyMarkup } = buildCardPayload(ownerSpec);
      const sent = await this.callSend<TgMessage>('sendMessage', {
        chat_id: ownerUserId,
        ...(completeId ? { reply_parameters: { message_id: completeId } } : {}),
        text: html,
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }, assertLive);
      this.recordOwnEcho(
        ownerUserId,
        spec.title ? `[${spec.title}]` : spec.body.slice(0, 100),
        sent,
      );
      return { messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)) };
    }
    this.claimTurnReplyTargetIfIdle(userId);
    const target = this.targetOf(userId);
    const { assertLive, completeId } = await this.sendCompleteCommand(target, spec);
    const { html, replyMarkup } = buildCardPayload(spec);
    const { params: replyParams, lease } = completeId
      ? { params: { reply_parameters: { message_id: completeId } }, lease: null }
      : this.leaseReplyTarget(userId);
    const sent = await this.callSend<TgMessage>('sendMessage', {
      ...target,
      ...replyParams,
      text: html,
      parse_mode: 'HTML',
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }, assertLive);
    this.commitReplyTarget(lease);
    if (questionGeneration === this.configVersion && opts?.questionRespondentId && /^\d+$/.test(opts.questionRespondentId)) {
      this.questionRespondents.set(encodeMessageId(String(sent.chat.id), String(sent.message_id)), { respondent: opts.questionRespondentId, closed: false });
      while (this.questionRespondents.size > 512) this.questionRespondents.delete(this.questionRespondents.keys().next().value!);
    }
    this.recordOwnEcho(userId, spec.title ? `[${spec.title}]` : spec.body.slice(0, 100), sent);
    return { messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)) };
  }

  private async sendCompleteCommand(
    target: { chat_id: string; message_thread_id?: number },
    spec: InteractiveCardSpec,
  ): Promise<{ assertLive: () => void; completeId?: number }> {
    const assertLive = this.captureOutboundGuard();
    const complete = buildCompleteCommand(spec);
    if (!complete) return { assertLive };
    let sent: TgMessage;
    if ('html' in complete) {
      sent = await this.callSend<TgMessage>('sendMessage', {
        ...target,
        text: complete.html,
        parse_mode: 'HTML',
        link_preview_options: LINK_PREVIEW_OPTIONS,
      }, assertLive);
    } else {
      const form = new FormData();
      for (const [key, value] of Object.entries(target)) form.set(key, String(value));
      form.set('document', new Blob([complete.fileText], { type: 'text/plain' }), COMPLETE_COMMAND_FILENAME);
      sent = await this.requireApi().callForm<TgMessage>('sendDocument', form);
    }
    if (!sent.message_id) throw new Error('telegram complete command has no message id');
    this.trackOwnMessageId(String(sent.chat.id), String(sent.message_id));
    return { assertLive, completeId: sent.message_id };
  }

  async updateInteractiveCard(messageId: string, spec: InteractiveCardSpec, opts?: { questionRespondentId?: string; questionClosed?: boolean }): Promise<void> {
    if (opts?.questionRespondentId && this.questionRespondents.get(messageId)?.respondent !== opts.questionRespondentId) {
      throw new Error('Telegram question belongs to an expired connection');
    }
    if (opts?.questionClosed) { const question = this.questionRespondents.get(messageId); if (question) question.closed = true; }
    const { chatId, messageId: nativeId } = decodeMessageId(messageId);
    const { html, replyMarkup } = buildCardPayload(spec);
    await this.editHtml(chatId, nativeId, html, replyMarkup);
  }

  async patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    const { chatId, messageId: nativeId } = decodeMessageId(messageId);
    if (!markdown.trim()) {
      await this.requireApi().call('deleteMessage', {
        chat_id: chatId, message_id: Number(nativeId),
      });
      return;
    }
    const { html } = markdownToTelegramHtml(markdown);
    await this.editHtml(chatId, nativeId, html, undefined);
  }

  async startStreamingText(
    userId: string,
    initial?: string,
    opts?: { threadTs?: string; turn?: string },
  ): Promise<StreamingTextHandle> {
    const turn = opts?.turn !== undefined ? this.outboundTurns.get(opts.turn) : undefined;
    if (turn && turn.userId === userId) {
      this.beginStreamRound(userId);
      return this.startTrackedStreaming(userId, initial, turn.replyTarget);
    }
    if (this.hasActiveOutboundTurn(userId)) {
      return this.createStreamingHandle(userId, initial, { detached: true });
    }
    this.claimTurnReplyTarget(userId);
    this.beginStreamRound(userId);
    return this.startTrackedStreaming(userId, initial);
  }

  private async startTrackedStreaming(
    userId: string,
    initial?: string,
    turnReplyTarget?: ReplyTarget | null,
  ): Promise<StreamingTextHandle> {
    try {
      const handle = await this.createStreamingHandle(
        userId,
        initial,
        turnReplyTarget === undefined ? undefined : { detached: false, turnReplyTarget },
      );
      return this.trackStreamRound(userId, handle);
    } catch (err) {
      this.endStreamRound(userId);
      throw err;
    }
  }

  private createStreamingHandle(
    userId: string,
    initial?: string,
    mode?: { detached: boolean; turnReplyTarget?: ReplyTarget | null },
  ): Promise<StreamingTextHandle> {
    const detached = mode?.detached === true;
    const turnScoped = mode?.turnReplyTarget !== undefined;
    const round: StreamRoundIdentity = {
      generation: this.configVersion,
      api: this.api,
      ownerUserId: this.ownerUserId,
      replyTarget: detached
        ? null
        : mode?.turnReplyTarget !== undefined
          ? mode.turnReplyTarget
          : (this.turnReplyTargets.get(userId) ?? null),
    };
    const roundTargetId = round.replyTarget?.messageId ?? null;
    const leaseRoundReply = (): LeasedReplyTarget =>
      this.leaseReplyTarget(userId, round.replyTarget);
    let firstFrameTried = false;
    return startTelegramStreaming(
      {
        send: async (markdown) => {
          this.assertRoundStillLive(round);
          firstFrameTried = true;
          const { messageId } = await this.sendRenderedChunk(
            userId,
            markdown,
            undefined,
            { recordEcho: false, rateLimit: 'throw', leased: leaseRoundReply() },
          );
          return messageId;
        },
        sendFinalChunk: async (markdown, part, reuseReplyTarget) => {
          this.assertRoundStillLive(round);
          const { messageId } = await this.sendRenderedChunk(
            userId,
            markdown,
            part === 0 && reuseReplyTarget ? roundTargetId : undefined,
            { leased: leaseRoundReply() },
          );
          return messageId;
        },
        edit: async (messageId, markdown) => {
          this.assertRoundStillLive(round);
          const { chatId, messageId: nativeId } = decodeMessageId(messageId);
          const { html } = markdownToTelegramHtml(markdown);
          await this.editHtml(chatId, nativeId, html, undefined, 'throw');
        },
        uploadImages: async (messageId, imageUrls, imageOpts) => {
          this.assertRoundStillLive(round);
          await this.uploadImages(
            messageId,
            imageUrls,
            () => this.assertRoundStillLive(round),
            imageOpts,
          );
        },
        chunk: chunkTelegramSource,
        extractImageUrls: (markdown) => markdownToTelegramHtml(markdown).imageUrls,
        sendFinal: async (markdown, reuseReplyTarget) => {
          this.assertRoundStillLive(round);
          const sent = await this.sendRichFinal(
            userId,
            markdown,
            turnScoped || reuseReplyTarget ? roundTargetId : undefined,
            leaseRoundReply(),
          );
          if (sent !== null && firstFrameTried && !reuseReplyTarget) {
            this.commitReplyTarget(round.replyTarget);
          }
          return sent;
        },
        deleteMessage: async (messageId) => {
          this.assertRoundStillLive(round);
          const { chatId, messageId: nativeId } = decodeMessageId(messageId);
          await this.requireApi().call('deleteMessage', {
            chat_id: chatId,
            message_id: Number(nativeId),
          });
        },
      },
      initial,
    );
  }

  async sendFile(userId: string, absPath: string, displayName?: string): Promise<SendFileResult> {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(absPath, { bigint: true });
    } catch {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (stat.size === 0n) return { ok: false, reason: 'EMPTY' };
    if (stat.size > BigInt(MAX_OUTBOUND_FILE_BYTES)) return { ok: false, reason: 'TOO_LARGE' };
    const api = this.api;
    if (!api) return { ok: false, reason: 'SEND_FAIL' };

    try {
      const target = this.targetOf(userId);
      const form = new FormData();
      form.set('chat_id', target.chat_id);
      if (target.message_thread_id !== undefined) {
        form.set('message_thread_id', String(target.message_thread_id));
      }
      const name = mediaDisplayName(absPath, displayName ?? path.basename(absPath));
      const sent = await uploadLocalMedia(api, form, absPath, name, 'auto');
      this.recordOwnEcho(userId, '', sent, [name]);
      return { ok: true, messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)) };
    } catch (err) {
      if (err instanceof TelegramApiError && err.errorCode === 413) {
        return { ok: false, reason: 'TOO_LARGE' };
      }
      return { ok: false, reason: 'UPLOAD_FAIL' };
    }
  }

  getBotApi(): TelegramApiClient | null {
    return this.api;
  }

  getBotId(): string {
    return this.botId ? String(this.botId) : '';
  }

  getBotUsername(): string {
    return this.botUsername;
  }

  resolveSendTarget(userId: string): { chat_id: string; message_thread_id?: number } {
    return this.targetOf(userId);
  }

  recordOutboundEcho(userId: string, text: string, sent: TgMessage, fileNames?: string[]): void {
    this.recordOwnEcho(userId, text, sent, fileNames);
  }

  async sendMedia(userId: string, input: TelegramOutboundMedia): Promise<{ messageId: string }> {
    const spec = TELEGRAM_OUTBOUND_MEDIA[input.kind];
    if (!spec) throw new Error(`unsupported telegram media kind: ${String(input.kind)}`);
    const api = this.requireApi();
    const assertLive = this.captureOutboundGuard(input.assertCurrent);
    const target = this.targetOf(userId);
    const caption = input.caption?.trim() ?? '';
    const captionAllowed = input.kind !== 'sticker' && input.kind !== 'video_note';
    const replyTo = input.replyToMessageId ? nativeMessageIdOf(input.replyToMessageId) : null;
    const reply = replyTo ? replyParamsFor(replyTo) : {};
    const echoName =
      input.absPath ? path.basename(input.absPath) : input.kind;
    let sent: TgMessage;
    if (input.absPath) {
      let stat: fs.BigIntStats;
      try {
        stat = fs.statSync(input.absPath, { bigint: true });
      } catch {
        throw new Error('NOT_FOUND');
      }
      if (stat.size === 0n) throw new Error('EMPTY');
      if (stat.size > BigInt(MAX_OUTBOUND_FILE_BYTES)) throw new Error('TOO_LARGE');
      const form = new FormData();
      form.set('chat_id', target.chat_id);
      if (target.message_thread_id !== undefined) {
        form.set('message_thread_id', String(target.message_thread_id));
      }
      if (reply.reply_parameters) form.set('reply_parameters', JSON.stringify(reply.reply_parameters));
      if (input.disableNotification) form.set('disable_notification', 'true');
      if (caption && captionAllowed) form.set('caption', caption);
      sent = await uploadLocalMedia(
        api,
        form,
        input.absPath,
        path.basename(input.absPath),
        input.kind,
        assertLive,
        input.expectedFileIdentity,
      );
    } else {
      const source = input.url?.trim() || input.fileId?.trim();
      if (!source) throw new Error('NO_SOURCE');
      sent = await this.callSend<TgMessage>(spec.method, {
        ...target,
        ...reply,
        ...(input.disableNotification ? { disable_notification: true } : {}),
        [spec.field]: source,
        ...(caption && captionAllowed ? { caption } : {}),
      }, assertLive);
    }
    let canEcho = true;
    try {
      assertLive();
    } catch {
      canEcho = false;
    }
    if (canEcho) this.recordOwnEcho(userId, caption, sent, [echoName]);
    return { messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)) };
  }

  async downloadFile(
    fileId: string,
    destDir: string,
    fileName?: string,
    opts?: { assertCurrent?: () => void; allowedRootDir?: string },
  ): Promise<{ absPath: string; size: number; fileName: string }> {
    const api = this.requireApi();
    opts?.assertCurrent?.();
    const file = await api.call<TgFile>(
      'getFile',
      { file_id: fileId },
      AbortSignal.timeout(BOT_DOWNLOAD_TIMEOUT_MS),
    );
    opts?.assertCurrent?.();
    if (!file.file_path) throw new Error('NO_FILE_PATH');
    if (file.file_size !== undefined && file.file_size > MAX_BOT_DOWNLOAD_BYTES) {
      throw new Error('TOO_LARGE');
    }
    const res = await fetchTelegramDownload(api, file.file_path, AbortSignal.timeout(BOT_DOWNLOAD_TIMEOUT_MS));
    opts?.assertCurrent?.();
    if (!res.ok) throw new Error(`DOWNLOAD_FAILED:${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    opts?.assertCurrent?.();
    if (bytes.byteLength > MAX_BOT_DOWNLOAD_BYTES) throw new Error('TOO_LARGE');
    const safeDir = ensureSafeDownloadDir(destDir, opts?.allowedRootDir);
    const base = safeFileName(fileName || path.basename(file.file_path)) || 'telegram-file';
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    let candidate = '';
    let fd: number | null = null;
    for (let n = 0; n < 10_000; n += 1) {
      const name = n === 0 ? base : `${stem}-${n}${ext}`;
      candidate = path.join(safeDir.dirPath, name);
      const checkDir = fs.lstatSync(safeDir.dirPath, { bigint: true });
      if (
        checkDir.isSymbolicLink()
        || !checkDir.isDirectory()
        || checkDir.dev !== safeDir.dev
        || checkDir.ino !== safeDir.ino
      ) {
        throw new Error('PERMISSION_DENIED');
      }
      try {
        fd = fs.openSync(candidate, openFlags, 0o600);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') continue;
        throw err;
      }
    }
    if (fd === null) throw new Error('DOWNLOAD_FAILED');
    let unlinkSafe = true;
    let openedStat: fs.BigIntStats | null = null;
    try {
      openedStat = fs.fstatSync(fd, { bigint: true });
      const postDir = fs.lstatSync(safeDir.dirPath, { bigint: true });
      if (
        postDir.isSymbolicLink()
        || !postDir.isDirectory()
        || postDir.dev !== safeDir.dev
        || postDir.ino !== safeDir.ino
        || !openedStat.isFile()
      ) {
        unlinkSafe = false;
        throw new Error('PERMISSION_DENIED');
      }
      opts?.assertCurrent?.();
      fs.writeFileSync(fd, bytes);
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      fd = null;
      if (unlinkSafe && openedStat) {
        try {
          const cleanupDir = fs.lstatSync(safeDir.dirPath, { bigint: true });
          const cleanupCand = fs.lstatSync(candidate, { bigint: true });
          if (
            !cleanupDir.isSymbolicLink()
            && cleanupDir.isDirectory()
            && cleanupDir.dev === safeDir.dev
            && cleanupDir.ino === safeDir.ino
            && !cleanupCand.isSymbolicLink()
            && cleanupCand.dev === openedStat.dev
            && cleanupCand.ino === openedStat.ino
          ) {
            fs.unlinkSync(candidate);
          }
        } catch {}
      }
      throw err;
    }
    fs.closeSync(fd);
    return { absPath: candidate, size: bytes.byteLength, fileName: path.basename(candidate) };
  }

  private handleMyChatMember(change: TgChatMemberUpdated, updateId: number): void {
    const chat = change.chat;
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;
    const wasIn = isChatMemberPresent(change.old_chat_member.status);
    const isIn = isChatMemberPresent(change.new_chat_member.status);
    if (wasIn === isIn) return;
    const admission = this.groupAdmission();
    admission.membership(
      chat, isIn, String(change.from.id) === this.ownerUserId, updateId,
      `${displayNameOf(change.from)} (${change.from.id})`,
    );
    const title = chat.title ?? String(chat.id);
    const actor = displayNameOf(change.from);
    const text = isIn
      ? `机器人 @${this.botUsername || 'bot'} 已被「${actor}」加入本群`
      : `机器人 @${this.botUsername || 'bot'} 已被「${actor}」移出本群`;
    this.emitGroupWindow({
      chatId: String(chat.id),
      threadId: '',
      messageId: `membership-${updateId}`,
      chatName: chat.title ?? null,
      author: { name: 'Telegram', isBot: true },
      text,
      sentAt: change.date * 1000,
    });
    const api = this.api;
    if (!this.ownerUserId || !api) return;
    const generation = this.configVersion;
    const signal = this.outboundAbortSignal();
    const noticeVars = { actor, title, chatId: chat.id };
    const notice = isIn
      ? tt('imBot.text.transport.telegram.groupJoined', '👥 我被「{{actor}}」加进了群「{{title}}」(chat_id: {{chatId}})。', noticeVars)
      : tt('imBot.text.transport.telegram.groupLeft', '👥 我被「{{actor}}」移出了群「{{title}}」(chat_id: {{chatId}})。', noticeVars);
    const notification = isIn && !admission.allows(chat.id)
      ? admission.request(chat, api, () => !this.disposing && generation === this.configVersion, signal)
      : admission.notifyMembership(api, notice, signal);
    void notification.catch((err) => {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`telegram membership notice failed: ${msg}`);
    });
  }

  async reactToMessage(messageId: string, emoji: string): Promise<string | null> {
    const api = this.api;
    if (!api) return null;
    try {
      const behavior = this.behaviorOf();
      if (behavior.emojiReactions === 'off') return null;
      if (this.ambientTriggerIds.has(messageId)) return null;
      let effective = emoji;
      if (emoji === '🤔') {
        effective = pickExpressiveReaction(PROCESSING_REACTION_POOL);
      } else if (behavior.emojiReactions === 'expressive') {
        if (emoji === '👍') {
          effective = pickExpressiveReaction(EXPRESSIVE_DONE_POOL);
        } else if (emoji === '👎') {
          effective = pickExpressiveReaction(EXPRESSIVE_ERROR_POOL);
        }
      }
      const { chatId, messageId: nativeId } = decodeMessageId(messageId);
      const isBig = emoji === '👍' || emoji === '👎';
      const react = (value: string) =>
        api.call('setMessageReaction', {
          chat_id: chatId,
          message_id: Number(nativeId),
          reaction: [{ type: 'emoji', emoji: value }],
          ...(isBig ? { is_big: true } : {}),
        });
      try {
        await react(effective);
        return effective;
      } catch (err) {
        if (effective !== emoji && err instanceof TelegramApiError && err.errorCode === 400) {
          await react(emoji);
          return emoji;
        }
        throw err;
      }
    } catch {
      return null;
    }
  }

  async removeMessageReaction(messageId: string): Promise<void> {
    const api = this.api;
    if (!api) return;
    const { chatId, messageId: nativeId } = decodeMessageId(messageId);
    await api.call('setMessageReaction', {
      chat_id: chatId,
      message_id: Number(nativeId),
      reaction: [],
    });
  }

  getStatus(): IMStatus {
    return this.status;
  }

  get botName(): string {
    return this.botDisplayName || this.botUsername || 'bot';
  }

  groupApprovalOf(chatId: string): 'pending' | 'approved' | 'denied' | null {
    if (!this.ownerUserId || !this.botId) return null;
    return this.groupAdmission().statusOf(chatId);
  }

  setGroupApproval(chatId: string, approved: boolean, title?: string | null): boolean {
    if (!this.ownerUserId || !this.botId) return false;
    return this.groupAdmission().setApproval(chatId, approved, title);
  }

  get botContextId(): string {
    return this.botId ? String(this.botId) : '';
  }

  private async connect(token: string, autoRetry = true, check?: () => void): Promise<boolean> {
    check?.();
    return (await this.connectAttempt(token, autoRetry, check)) === 'connected';
  }

  private async connectAttempt(
    token: string,
    autoRetry: boolean,
    check?: () => void,
  ): Promise<'connected' | 'failed' | 'timed-out'> {
    const generation = this.configVersion;
    this.setStatus({ kind: 'connecting' });
    const probe = await this.probeCredentials(token, check);
    check?.();
    if (this.configVersion !== generation || this.disposing) return 'failed';
    if (!probe.ok) {
      this.setStatus(probe.status);
      if (autoRetry && probe.retryable) {
        this.connectionRetry.schedule(() => {
          if (this.configVersion !== generation || this.disposing) return;
          if (this.offlineFlagState() !== 'absent') return;
          void this.connect(token, true, check).catch(() => {});
        }, { minimumDelayMs: probe.retryDelayMs });
      }
      return probe.timedOut ? 'timed-out' : 'failed';
    }
    const { api, me } = probe;
    const offlineFlagState = this.offlineFlagState();
    if (offlineFlagState !== 'absent') {
      if (offlineFlagState === 'unknown') {
        this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
      } else {
        this.botId = me.id;
        this.setStatus({ kind: 'offline', appId: String(me.id) });
      }
      this.log.info('connect result discarded: offline flag is set or unreadable after getMe');
      return 'failed';
    }
    return this.activateConnection(api, me);
  }

  private async probeCredentials(token: string, assertCommit?: () => void) {
    const api = (this.opts.apiFactory ?? createTelegramApiClient)(token);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), CONNECT_HANDSHAKE_TIMEOUT_MS);
    try {
      const webhook = await api.call<{ url?: string }>('getWebhookInfo', undefined, deadline.signal);
      if (webhook?.url) throw new TelegramApiError('getWebhookInfo', 409, 'Webhook is configured');
      assertCommit?.();
      const me = await api.call<TgUser>('getMe', undefined, deadline.signal);
      return { ok: true as const, api, me };
    } catch (err) {
      assertCommit?.();
      const timedOut = deadline.signal.aborted;
      if (timedOut) this.log.warn(`getMe timed out after ${CONNECT_HANDSHAKE_TIMEOUT_MS}ms`);
      if (!timedOut && !(err instanceof TelegramApiError)) {
        this.log.warn(`telegram getMe failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const webhookConfigured = err instanceof TelegramApiError && err.method === 'getWebhookInfo' && err.errorCode === 409;
      const status: IMStatus = webhookConfigured
        ? { kind: 'error', reason: 'webhook configured; remove it before enabling polling', code: 'provider-api' }
        : timedOut
          ? { kind: 'error', reason: 'handshake timed out', code: 'network' }
          : mapConnectErrorToStatus(err);
      return { ok: false as const, status, timedOut,
        retryable: timedOut || (!webhookConfigured && (!(err instanceof TelegramApiError)
          || err.errorCode === 429 || err.errorCode >= 500)),
        retryDelayMs: err instanceof TelegramApiError ? (err.retryAfterSec ?? 0) * 1_000 : 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  private activateConnection(api: TelegramApiClient, me: TgUser): 'connected' {
    this.connectionRetry.reset();
    this.api = api;
    this.botId = me.id;
    this.botUsername = me.username ?? '';
    this.botDisplayName = me.first_name ?? '';
    this.setStatus({ kind: 'connected', appId: String(me.id) });
    this.startPolling(api);
    this.registerOwnerCommandMenu();
    return 'connected';
  }

  async syncBotProfileName(name: string): Promise<boolean> {
    const api = this.api;
    if (!api) return false;
    try {
      await api.call('setMyName', { name: name.slice(0, 64) });
      this.botDisplayName = name.slice(0, 64);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`telegram setMyName failed: ${msg}`);
      return false;
    }
  }

  private registerOwnerCommandMenu(): void {
    const api = this.api;
    const menu = this.opts.commandMenu;
    if (!api || !menu?.length || !this.ownerUserId) return;
    void api
      .call('setMyCommands', {
        commands: menu,
        scope: { type: 'chat', chat_id: Number(this.ownerUserId) },
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`telegram command menu register failed (non-fatal): ${msg}`);
      });
  }

  private startPolling(api: TelegramApiClient): void {
    const abort = new AbortController();
    this.pollAbort = abort;
    const generation = this.configVersion;
    this.pollLoop = this.runPollLoop(api, abort, generation).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`telegram poll loop exited unexpectedly: ${msg}`);
    });
  }

  private async runPollLoop(
    api: TelegramApiClient,
    abort: AbortController,
    generation: number,
  ): Promise<void> {
    let offset = this.readPersistedOffset();
    this.lastSeenOffset = offset;
    const backoff = new ConnectionBackoff({ jitterMinRatio: 1 });
    while (!abort.signal.aborted && this.configVersion === generation) {
      try {
        const requestedOffset = this.cappedOffset(generation);
        const batch = await this.withPollRequestAbort(abort.signal, (signal) =>
          api.call<TgUpdate[]>(
            'getUpdates',
            {
              offset: requestedOffset,
              timeout: POLL_TIMEOUT_SEC,
              allowed_updates: ['message', 'callback_query', 'my_chat_member'],
            },
            signal,
          ),
        );
        if (abort.signal.aborted || this.configVersion !== generation) return;
        backoff.reset();
        if (this.status.kind !== 'connected') {
          this.setStatus({ kind: 'connected', appId: String(this.botId) });
        }
        const unseen = requestedOffset < offset ? batch.filter(update => update.update_id >= offset) : batch;
        if (batch.length && !unseen.length) {
          if (this.cappedOffset(generation) <= requestedOffset) {
            await this.withPollRequestAbort(abort.signal, (signal) =>
              sleep(batch.length >= 100 ? 1_000 : PENDING_UPDATE_REPOLL_MS, signal),
            );
          }
          continue;
        }
        const nativeIdentity = (update: TgUpdate) => update.message
          ? encodeMessageId(String(update.message.chat.id), String(update.message.message_id)) : '';
        const lookup = this.retainedInboundMessages(String(this.botId), unseen.map(nativeIdentity).filter(Boolean));
        const retained = lookup ? new Set(await lookup) : undefined;
        if (abort.signal.aborted || this.configVersion !== generation) return;
        const updates = retained?.size
          ? unseen.filter((update) => {
              const native = nativeIdentity(update);
              return !native || !retained.has(native);
            })
          : unseen;
        const consumedIndices = new Set<number>();
        for (let i = 0; i < updates.length; i += 1) {
          const update = updates[i]!;
          if (abort.signal.aborted || this.configVersion !== generation) return;
          if (consumedIndices.has(i)) continue;
          let pairedSiblings: PairedForwardedSibling[] | undefined;
          const m = update.message;
          if (
            m &&
            m.from &&
            m.from.id !== this.botId &&
            isCommentEligibleForForwardPairing(m) &&
            this.canCommentAcceptForwardedMedia(m)
          ) {
            const senderKey = `${m.chat.id}:${laneThreadIdOf(m)}:${m.from.id}`;
            const pendingBurst = this.pendingForwardBursts.get(senderKey);
            const pendingCount =
              pendingBurst && !pendingBurst.settled ? pendingBurst.messages.length : 0;
            const maxToCollect = Math.max(0, FORWARD_BURST_MAX_MESSAGES - pendingCount);
            const collected: PairedForwardedSibling[] = [];
            for (
              let j = i + 1;
              j < updates.length && collected.length < maxToCollect;
              j += 1
            ) {
              if (consumedIndices.has(j)) continue;
              const nextUpdate = updates[j];
              const nextMsg = nextUpdate?.message;
              if (!nextMsg || !nextMsg.from) continue;
              if (`${nextMsg.chat.id}:${laneThreadIdOf(nextMsg)}:${nextMsg.from.id}` !== senderKey) {
                continue;
              }
              if (!isStandaloneForwardedMedia(nextMsg)) break;
              const gapSec =
                m.date > 0 && nextMsg.date > 0 ? Math.abs(nextMsg.date - m.date) : 0;
              if (gapSec > FORWARD_BATCH_PAIR_MAX_GAP_SEC) break;
              if (!this.canCommentPairWithForwardedMedia(m, [nextMsg])) break;
              collected.push({ message: nextMsg, updateId: nextUpdate.update_id });
              consumedIndices.add(j);
            }
            if (collected.length > 0) pairedSiblings = collected;
          }
          if (update.my_chat_member) await this.dispatchUpdate(update, generation);
          else if (m && this.durableInputCandidate(m) && !pairedSiblings?.length)
            void this.dispatchUpdate(update, generation, undefined, true);
          else void this.dispatchUpdate(update, generation, pairedSiblings);
          if (abort.signal.aborted || this.configVersion !== generation) return;
        }
        if (unseen.length) {
          for (const update of unseen) offset = Math.max(offset, update.update_id + 1);
          this.lastSeenOffset = offset;
          this.persistOffsetCapped();
        }
        if (batch.length > 0 && this.cappedOffset(generation) < offset) {
          await this.withPollRequestAbort(abort.signal, (signal) =>
            sleep(PENDING_UPDATE_REPOLL_MS, signal),
          );
        }
      } catch (err) {
        if (abort.signal.aborted || this.configVersion !== generation) return;
        if (err instanceof Error && (err.message === 'aborted' || err.name === 'AbortError')) continue;
        if (err instanceof TelegramGroupAdmissionStorageError) {
          this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
          abort.abort();
          return;
        }
        if (err instanceof TelegramApiError && err.errorCode === 409) {
          this.setStatus({ kind: 'conflict', appId: String(this.botId) });
          await sleep(POLL_CONFLICT_RETRY_MS, abort.signal);
          continue;
        }
        if (err instanceof TelegramApiError && (err.errorCode === 401 || err.errorCode === 404)) {
          this.setStatus({ kind: 'error', reason: 'invalid token', code: 'invalid-token' });
          return;
        }
        if (this.status.kind === 'connected') this.setStatus({ kind: 'connecting' });
        await sleep(backoff.nextDelay(err instanceof TelegramApiError
          ? (err.retryAfterSec ?? 0) * 1_000 : 0), abort.signal);
      }
    }
  }

  private async stopPolling(): Promise<void> {
    this.connectionRetry.reset();
    this.clearPendingAlbums();
    this.inflightUpdates.clear();
    this.chatQueues.clear();
    this.pollRequestAbort?.abort();
    this.pollRequestAbort = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.pollLoop) {
      try {
        await this.pollLoop;
      } catch {
      }
      this.pollLoop = null;
    }
    this.api = null;
  }

  private dispatchUpdate(
    update: TgUpdate,
    generation: number,
    pairedSiblings?: PairedForwardedSibling[],
    awaitAdmission = false,
  ): Promise<void> {
    const chatId =
      update.message?.chat.id ??
      update.callback_query?.message?.chat.id ??
      update.my_chat_member?.chat.id ??
      'global';
    const key = String(chatId);
    const inflightKey = Symbol();
    this.inflightUpdates.set(inflightKey, { updateId: update.update_id, generation });
    const prev = this.chatQueues.get(key) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (this.disposing || this.configVersion !== generation) return;
        let transientBackoff: ConnectionBackoff | undefined;
        for (;;) {
          try {
            await this.handleUpdate(update, pairedSiblings, awaitAdmission);
            return;
          } catch (err) {
            if (this.disposing || this.configVersion !== generation) return;
            if (err instanceof TelegramGroupAdmissionStorageError) {
              this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
              this.pollRequestAbort?.abort();
              this.pollAbort?.abort();
              return;
            }
            if (!awaitAdmission) {
              const msg = err instanceof Error ? err.message : String(err);
              this.log.warn(`telegram update handling failed: ${msg}`);
              return;
            }
            transientBackoff ??= new ConnectionBackoff({ jitterMinRatio: 1 });
            this.log.warn('telegram durable admission deferred');
            await sleep(transientBackoff.nextDelay(), this.pollAbort?.signal);
            if (this.disposing || this.configVersion !== generation) return;
          }
        }
      })
      .finally(() => {
        this.inflightUpdates.delete(inflightKey);
        if (this.chatQueues.get(key) === next) this.chatQueues.delete(key);
        this.onOffsetFloorReleased(generation);
      });
    this.chatQueues.set(key, next);
    return next;
  }

  inboxGroupAuthority(event: IMMessageEvent): string | undefined {
    const lane = decodeLaneUserId(event.senderId);
    if (!lane || lane.chatId !== event.chatId || event.contextId !== String(this.botId) ||
        !event.speaker || event.speaker.isOwner !== (event.speaker.id === this.ownerUserId) ||
        (!event.speaker.isOwner && !this.groupAdmission().allows(Number(lane.chatId)))) return;
    return this.groupAdmission().authorityStamp(lane.chatId);
  }

  restoreInboxInput(event: IMMessageEvent): void {
    if (event.channelName !== 'telegram' || event.contextId !== String(this.botId) || this.status.kind !== 'connected' ||
        (event.speaker ? !this.inboxGroupAuthority(event) : event.senderId !== this.ownerUserId || event.chatId !== event.senderId)) {
      throw new Error('Telegram input binding changed');
    }
    const lane = decodeLaneUserId(event.senderId);
    this.startTypingLoop(event.chatId, lane?.threadId ? Number(lane.threadId) : undefined);
  }

  private durableInputCandidate(m: TgMessage, aggregate = false): boolean {
    if (!this.hasInboundAdmission || !m.from ||
        !Boolean(m.text?.trim() || m.caption?.trim() || hasDownloadableMedia(m)) ||
        (!aggregate && (m.media_group_id || isStandaloneForwardedMedia(m))) || m.has_protected_content) return false;
    if (m.chat.type === 'private') return String(m.from.id) === this.ownerUserId && !m.message_thread_id;
    return (m.chat.type === 'group' || m.chat.type === 'supergroup') &&
      Boolean(detectGroupTrigger(m, this.botId, this.botUsername, this.botDisplayName));
  }

  private async admitAggregate(event: IMMessageEvent, generation: number): Promise<boolean> {
    const signal = this.pollAbort?.signal;
    const backoff = new ConnectionBackoff({ jitterMinRatio: 1 });
    while (!this.disposing && this.configVersion === generation && !signal?.aborted) {
      try {
        return await this.admitInbound(event);
      } catch {
        this.log.warn('telegram aggregate admission deferred');
        await sleep(backoff.nextDelay(), signal);
      }
    }
    return true;
  }

  private async handleUpdate(
    update: TgUpdate,
    pairedSiblings?: PairedForwardedSibling[],
    awaitAdmission = false,
  ): Promise<void> {
    if (this.disposing) return;
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.my_chat_member) {
      this.handleMyChatMember(update.my_chat_member, update.update_id);
      return;
    }
    const m = update.message;
    if (!m || !m.from) return;
    if (m.from.id === this.botId) return;

    const generation = this.configVersion;
    const isGroup = m.chat.type === 'group' || m.chat.type === 'supergroup';
    if (isGroup) {
      if (!this.groupAdmission().allows(m.chat.id)) {
        await this.requestGroupAdmission(m.chat);
        if (this.disposing || generation !== this.configVersion) return;
        if (String(m.from.id) !== this.ownerUserId) return;
      }
    }

    if (m.media_group_id) {
      if (isGroup) {
        this.emitGroupWindow(groupWindowEntryOf(m), m);
        this.rememberGroupMedia(m);
      }
      this.bufferAlbumMessage(m, update.update_id);
      return;
    }

    const burstKey = `${m.chat.id}:${laneThreadIdOf(m)}:${m.from.id}`;

    if (!pairedSiblings?.length && isStandaloneForwardedMedia(m)) {
      if (isGroup) {
        this.emitGroupWindow(groupWindowEntryOf(m), m);
        this.rememberGroupMedia(m);
      }
      this.bufferForwardBurstMessage(m, update.update_id, burstKey);
      return;
    }

    let absorbedBurst: PendingForwardBurst | null = null;
    const mergedSiblings: TgMessage[] = [];
    const overflowSiblings: PairedForwardedSibling[] = [];
    if (isCommentEligibleForForwardPairing(m)) {
      const pending = this.pendingForwardBursts.get(burstKey);
      if (pending && !pending.settled && this.canCommentPairWithForwardedMedia(m, pending.messages)) {
        absorbedBurst = this.claimPendingForwardBurst(burstKey, pending);
        mergedSiblings.push(...absorbedBurst.messages);
      }
    }
    if (pairedSiblings?.length) {
      for (const sibling of pairedSiblings) {
        if (isGroup) {
          this.emitGroupWindow(groupWindowEntryOf(sibling.message), sibling.message);
          this.rememberGroupMedia(sibling.message);
        }
        if (
          mergedSiblings.length < FORWARD_BURST_MAX_MESSAGES &&
          this.canCommentPairWithForwardedMedia(m, [sibling.message])
        ) {
          mergedSiblings.push(sibling.message);
        } else {
          overflowSiblings.push(sibling);
        }
      }
    }

    const releaseAbsorbedBurst = (): void => {
      if (!absorbedBurst) return;
      this.forwardBurstsInFlight.delete(absorbedBurst);
      absorbedBurst.resolveDone();
      absorbedBurst = null;
    };

    try {
      const gates = [
        ...[...this.albumsInFlight]
          .filter((album) => album.chatId === String(m.chat.id))
          .map((album) => album.done),
        ...[...this.forwardBurstsInFlight]
          .filter((burst) => burst !== absorbedBurst && burst.senderKey === burstKey)
          .map((burst) => burst.done),
      ];
      if (gates.length > 0) {
        await Promise.all(gates);
        if (this.disposing || this.configVersion !== generation) return;
      }

      if (mergedSiblings.length > 0) {
        this.rememberMergedSiblings(String(m.chat.id), m.message_id, mergedSiblings);
      }
      await this.processInboundMessage(m, mergedSiblings, { awaitAdmission });
    } finally {
      releaseAbsorbedBurst();
      if (overflowSiblings.length > 0 && !this.disposing && this.configVersion === generation) {
        for (const overflow of overflowSiblings) {
          this.bufferForwardBurstMessage(overflow.message, overflow.updateId, burstKey);
        }
      }
    }
  }

  private detectExplicitGroupTrigger(m: TgMessage): { text: string } | null {
    if ((m.chat.type !== 'group' && m.chat.type !== 'supergroup') || !m.from) return null;
    let trigger = detectGroupTrigger(m, this.botId, this.botUsername, this.botDisplayName);
    const isOwner = String(m.from.id) === this.ownerUserId;
    if (!trigger && isOwner) {
      const plain = (m.text ?? '').trim();
      const firstToken = plain.split(/\s/, 1)[0] ?? '';
      if (/^\/[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(firstToken)) trigger = { text: plain };
    }
    if (!trigger) return null;
    const probe = trigger.text.trimStart();
    const isCommand = probe.startsWith('/') || probe.startsWith('!');
    if (isCommand && !isOwner) return null;
    return trigger;
  }

  private canCommentAcceptForwardedMedia(comment: TgMessage): boolean {
    if (comment.chat.type === 'private') return true;
    if (comment.chat.type !== 'group' && comment.chat.type !== 'supergroup') return false;
    if (this.detectExplicitGroupTrigger(comment) !== null) return true;
    const activation = this.behaviorOf().groupActivation?.[String(comment.chat.id)] ?? 'mention';
    return activation === 'always';
  }

  private canCommentPairWithForwardedMedia(
    comment: TgMessage,
    media: readonly TgMessage[],
  ): boolean {
    if (comment.chat.type === 'private') return true;
    if (comment.chat.type !== 'group' && comment.chat.type !== 'supergroup') return false;
    if (this.detectExplicitGroupTrigger(comment) !== null) return true;
    const activation = this.behaviorOf().groupActivation?.[String(comment.chat.id)] ?? 'mention';
    if (activation !== 'always') return false;
    return !media.some((item) => this.detectExplicitGroupTrigger(item) !== null);
  }

  private claimPendingForwardBurst(
    key: string,
    burst: PendingForwardBurst,
  ): PendingForwardBurst {
    if (burst.timer) {
      clearTimeout(burst.timer);
      burst.timer = null;
    }
    burst.settled = true;
    this.pendingForwardBursts.delete(key);
    return burst;
  }

  private bufferForwardBurstMessage(m: TgMessage, updateId: number, key: string): void {
    const generation = this.configVersion;
    const settleMs = Math.max(0, this.opts.forwardBurstSettleMs ?? FORWARD_BURST_SETTLE_MS);
    const existing = this.pendingForwardBursts.get(key);
    let burst: PendingForwardBurst;
    if (existing && !existing.settled && existing.messages.length < FORWARD_BURST_MAX_MESSAGES) {
      existing.messages.push(m);
      if (existing.timer) clearTimeout(existing.timer);
      burst = existing;
    } else {
      if (existing && !existing.settled) {
        existing.settled = true;
        this.pendingForwardBursts.delete(key);
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      burst = {
        messages: [m],
        timer: null,
        firstUpdateId: updateId,
        chatId: String(m.chat.id),
        senderKey: key,
        done,
        resolveDone,
        settled: false,
      };
      this.pendingForwardBursts.set(key, burst);
      this.forwardBurstsInFlight.add(burst);
    }
    const delay = burst.messages.length >= FORWARD_BURST_MAX_MESSAGES ? 0 : settleMs;
    burst.timer = setTimeout(() => {
      burst.timer = null;
      burst.settled = true;
      if (this.pendingForwardBursts.get(key) === burst) {
        this.pendingForwardBursts.delete(key);
      }
      const finish = () => {
        this.forwardBurstsInFlight.delete(burst);
        burst.resolveDone();
        this.onOffsetFloorReleased(generation);
      };
      if (this.disposing || this.configVersion !== generation) {
        finish();
        return;
      }
      const primary =
        burst.messages.find((x) => this.detectExplicitGroupTrigger(x) !== null) ??
        burst.messages.find(
          (x) =>
            (x.text ?? x.caption ?? '') !== '' ||
            x.reply_to_message !== undefined ||
            x.external_reply !== undefined,
        ) ??
        burst.messages[0]!;
      const siblings = burst.messages.filter((x) => x !== primary);
      if (siblings.length > 0) {
        this.rememberMergedSiblings(String(primary.chat.id), primary.message_id, siblings);
      }
      void this.processInboundMessage(primary, siblings, { skipGroupWindow: true })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log.warn(`telegram forward burst handling failed: ${msg}`);
        })
        .finally(finish);
    }, delay);
  }

  private rememberMergedSiblings(
    chatId: string,
    triggerMessageId: number,
    siblings: readonly TgMessage[],
  ): void {
    if (siblings.length === 0) return;
    const key = this.groupMediaKey(chatId, String(triggerMessageId));
    const existing = this.mergedSiblingIdsByTrigger.get(key) ?? new Set<number>();
    for (const sibling of siblings) existing.add(sibling.message_id);
    this.mergedSiblingIdsByTrigger.delete(key);
    this.mergedSiblingIdsByTrigger.set(key, existing);
    while (this.mergedSiblingIdsByTrigger.size > MERGED_SIBLINGS_CACHE_MAX) {
      const oldest = this.mergedSiblingIdsByTrigger.keys().next().value;
      if (oldest === undefined) break;
      this.mergedSiblingIdsByTrigger.delete(oldest);
    }
  }

  private bufferAlbumMessage(m: TgMessage, updateId: number): void {
    const key = `${m.chat.id}:${m.media_group_id}`;
    const generation = this.configVersion;
    const existing = this.pendingAlbums.get(key);
    let album: PendingAlbum;
    if (existing && !existing.settled) {
      existing.messages.push(m);
      if (existing.timer) clearTimeout(existing.timer);
      album = existing;
    } else {
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      album = {
        messages: [m],
        timer: null,
        firstUpdateId: updateId,
        chatId: String(m.chat.id),
        done,
        resolveDone,
        settled: false,
      };
      this.pendingAlbums.set(key, album);
      this.albumsInFlight.add(album);
    }
    album.timer = setTimeout(() => {
      album.settled = true;
      this.pendingAlbums.delete(key);
      const finish = () => {
        this.albumsInFlight.delete(album);
        album.resolveDone();
        this.onOffsetFloorReleased(generation);
      };
      if (this.disposing || this.configVersion !== generation) {
        finish();
        return;
      }
      const primary =
        album.messages.find((x) => this.detectExplicitGroupTrigger(x) !== null) ??
        album.messages.find((x) => (x.text ?? x.caption ?? '') !== '' || x.reply_to_message) ??
        album.messages[0];
      const siblings = album.messages.filter((x) => x !== primary);
      void this.processInboundMessage(primary, siblings, { skipGroupWindow: true })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log.warn(`telegram album handling failed: ${msg}`);
        })
        .finally(finish);
    }, ALBUM_SETTLE_MS);
  }

  private groupMediaKey(chatId: string, messageId: string): string {
    return `${this.botId}:${chatId}:${messageId}`;
  }

  private rememberGroupMedia(m: TgMessage): void {
    if (m.has_protected_content === true || !hasDownloadableMedia(m)) return;
    const key = this.groupMediaKey(String(m.chat.id), String(m.message_id));
    this.groupMediaPool.delete(key);
    this.groupMediaPool.set(key, m);
    while (this.groupMediaPool.size > GROUP_MEDIA_POOL_MAX) {
      const oldest = this.groupMediaPool.keys().next().value;
      if (oldest === undefined) break;
      this.groupMediaPool.delete(oldest);
    }
  }

  async readGroupHistoryImage(fileId: string): Promise<Buffer | null> {
    const api = this.api;
    if (!api || this.disposing) return null;
    const generation = this.configVersion;
    const bytes = await fetchTelegramFileBytes(
      { api, contextId: String(this.botId), history: true },
      fileId,
    );
    return !this.disposing && generation === this.configVersion ? bytes : null;
  }

  async collectGroupHistoryMedia(
    chatId: string,
    messageIds: readonly string[],
    trigger?: IMMessageEvent['telegramHistoryTrigger'],
    options?: {
      attachmentMessageIds?: readonly string[];
      provided?: readonly IMAttachment[];
      imagesOnly?: boolean;
      sameSenderId?: string;
      maxAgeMs?: number;
      maxImages?: number;
    },
  ): Promise<{ attachments: Array<IMAttachment & { author: string }>; unavailable: string[] }> {
    const api = this.api;
    if (messageIds.length === 0) return { attachments: [], unavailable: [] };
    if (!api) {
      return {
        attachments: [],
        unavailable: (options?.attachmentMessageIds ?? []).map(
          (id) => `历史消息 ${id}：连接不可用，未提供附件原件`,
        ),
      };
    }
    const poolCutoff = Date.now() - GROUP_MEDIA_POOL_TTL_MS;
    const referenceMs = trigger?.date && trigger.date > 0 ? trigger.date * 1_000 : Date.now();
    const cutoff =
      options?.maxAgeMs !== undefined
        ? Math.max(poolCutoff, referenceMs - options.maxAgeMs)
        : poolCutoff;
    const repliedId = trigger?.reply_to_message?.message_id;
    const mergedSiblingIds =
      trigger?.message_id !== undefined
        ? this.mergedSiblingIdsByTrigger.get(this.groupMediaKey(chatId, String(trigger.message_id)))
        : undefined;
    const cached = messageIds
      .map((id) => this.groupMediaPool.get(this.groupMediaKey(chatId, id)))
      .filter((m): m is TgMessage => m !== undefined && m.date * 1_000 >= cutoff);
    let messages = cached
      .filter(
        (m) =>
          m.message_id !== repliedId &&
          !mergedSiblingIds?.has(m.message_id) &&
          (trigger?.media_group_id === undefined || m.media_group_id !== trigger.media_group_id) &&
          (options?.sameSenderId === undefined ||
            String(m.from?.id ?? '') === options.sameSenderId) &&
          (!options?.imagesOnly || expectedAttachmentKind(m) === 'image'),
      )
      .sort((a, b) => a.message_id - b.message_id);
    if (options?.imagesOnly && options?.maxImages !== undefined && messages.length > options.maxImages) {
      messages = messages.slice(-Math.max(0, options.maxImages));
    }
    const availableIds = new Set(cached.map((m) => String(m.message_id)));
    const missing = (options?.attachmentMessageIds ?? [])
      .filter(
        (id) =>
          id !== String(repliedId) &&
          !mergedSiblingIds?.has(Number(id)) &&
          !availableIds.has(id),
      )
      .map((id) => `历史消息 ${id}：附件原件不在可用缓存中，仅提供历史记录`);
    if (messages.length === 0) return { attachments: [], unavailable: missing };
    const generation = this.configVersion;
    const stagedDiscards: Array<() => Promise<void>> = [];
    const collected = await collectGroupHistoryMedia(messages, {
      api,
      provided: options?.provided,
      stagedDiscards,
      ...(options?.imagesOnly ? { imagesOnly: true } : {}),
      ...(options?.maxImages !== undefined ? { maxImages: options.maxImages } : {}),
      ...(this.host.media ? { media: this.host.media } : {}),
      ...(this.host.files ? { files: this.host.files } : {}),
    });
    if (this.disposing || this.configVersion !== generation) {
      await this.discardStagedMedia(stagedDiscards);
      return { attachments: [], unavailable: [] };
    }
    return { ...collected, unavailable: [...collected.unavailable, ...missing] };
  }

  private async discardStagedMedia(discards: Array<() => Promise<void>>): Promise<void> {
    for (const discard of discards) {
      try {
        await discard();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`telegram staged media discard failed: ${msg}`);
      }
    }
  }

  private clearPendingAlbums(): void {
    for (const album of this.albumsInFlight) {
      if (album.timer) clearTimeout(album.timer);
      album.resolveDone();
    }
    this.pendingAlbums.clear();
    this.albumsInFlight.clear();
    for (const burst of this.forwardBurstsInFlight) {
      if (burst.timer) clearTimeout(burst.timer);
      burst.resolveDone();
    }
    this.pendingForwardBursts.clear();
    this.forwardBurstsInFlight.clear();
  }

  private staleMessageAgeMs(m: TgMessage): number | null {
    if (!Number.isFinite(m.date) || m.date <= 0) return null;
    const age = Date.now() - m.date * 1_000;
    return age > STALE_MESSAGE_MS ? age : null;
  }

  private logStaleSkip(ageMs: number, chatType: string, messageId: number): void {
    this.log.info(
      `telegram stale message skipped (${Math.round(ageMs / 1_000)}s old ${chatType} message=${messageId})`,
    );
  }

  private async processInboundMessage(
    m: TgMessage,
    siblings: TgMessage[] = [],
    opts: { skipGroupWindow?: boolean; awaitAdmission?: boolean } = {},
  ): Promise<void> {
    if (!m.from) return;
    const respondent = m.reply_to_message && this.questionRespondents.get(encodeMessageId(String(m.chat.id), String(m.reply_to_message.message_id)));
    if (respondent && !respondent.closed && respondent.respondent !== String(m.from.id)) return;
    if ((m.chat.type === 'group' || m.chat.type === 'supergroup')
      && String(m.from.id) !== this.ownerUserId && !this.groupAdmission().allows(m.chat.id)) return;
    const staleFor = this.staleMessageAgeMs(m);
    if (respondent && !respondent.closed && staleFor === null && m.text?.trim() && !m.text.startsWith('/')
      && (m.chat.type !== 'private' || String(m.from.id) === this.ownerUserId)) {
      const event: IMCardActionEvent = { channelName: 'telegram',
        senderId: m.chat.type === 'private' ? String(m.from.id) : this.resolveGroupLane(m),
        chatId: String(m.chat.id), messageId: encodeMessageId(String(m.chat.id), String(m.reply_to_message!.message_id)),
        buttonId: 'question:reply', actorId: String(m.from.id), actorIsOwner: String(m.from.id) === this.ownerUserId,
        payload: { answerText: m.text },
      };
      for (const handler of this.cardActionHandlers) { try { handler(event); } catch { } }
      return;
    }

    if (m.chat.type === 'private') {
      if (staleFor !== null) {
        this.logStaleSkip(staleFor, 'private', m.message_id);
        return;
      }
      if (String(m.from.id) !== this.ownerUserId) {
        this.maybeSendStrangerNotice(String(m.from.id), String(m.chat.id), m.message_id);
        return;
      }
      const acceptedConfigVersion = this.configVersion;
      const stagedDiscards: Array<() => Promise<void>> = [];
      const event = await normalizeMessage(m, {
        api: this.requireApi(),
        contextId: String(this.botId),
        stagedDiscards,
        ...(siblings.length > 0 ? { siblings } : {}),
        ...(this.host.media ? { media: this.host.media } : {}),
        ...(this.host.files ? { files: this.host.files } : {}),
      });
      if (this.disposing || this.configVersion !== acceptedConfigVersion) {
        await this.discardStagedMedia(stagedDiscards);
        return;
      }
      const aggregate = siblings.length > 0 || Boolean(m.media_group_id) || isStandaloneForwardedMedia(m);
      if ((opts.awaitAdmission || aggregate) && !event.protectedContent && this.durableInputCandidate(m, aggregate) &&
          (aggregate ? await this.admitAggregate(event, acceptedConfigVersion) : await this.admitInbound(event))) return;
      if (this.behaviorOf().replyQuoteDm === 'first') {
        this.queueReplyTarget(String(m.from.id), String(m.message_id));
      }
      this.startTypingLoop(String(m.chat.id));
      this.emitMessage({ ...event, verifiedOwnerRespondentId: String(m.from.id) });
      return;
    }

    if (m.chat.type === 'group' || m.chat.type === 'supergroup') {
      if (!opts.skipGroupWindow) {
        this.emitGroupWindow(groupWindowEntryOf(m), m);
        this.rememberGroupMedia(m);
      }
      if (staleFor !== null) {
        this.logStaleSkip(staleFor, m.chat.type, m.message_id);
        return;
      }

      let trigger = detectGroupTrigger(m, this.botId, this.botUsername, this.botDisplayName);
      let ambient = false;
      const isOwner = String(m.from.id) === this.ownerUserId;
      if (!trigger && isOwner) {
        const plain = (m.text ?? '').trim();
        const firstToken = plain.split(/\s/, 1)[0] ?? '';
        if (/^\/[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(firstToken)) trigger = { text: plain };
      }
      if (!trigger) {
        const activation = this.behaviorOf().groupActivation?.[String(m.chat.id)] ?? 'mention';
        if (activation !== 'always') return;
        const plain = (m.text ?? m.caption ?? '').trim();
        if (!plain) return;
        trigger = { text: plain };
        ambient = true;
      }
      {
        const probe = trigger.text.trimStart();
        const isCommand = probe.startsWith('/') || probe.startsWith('!');
        if (isCommand && (!isOwner || ambient)) return;
      }
      const laneUserId = this.resolveGroupLane(m);
      const aggregate = siblings.length > 0 || Boolean(m.media_group_id) || isStandaloneForwardedMedia(m);
      const durableCandidate = (opts.awaitAdmission || aggregate) && this.durableInputCandidate(m, aggregate);
      if (!durableCandidate && this.behaviorOf().replyQuoteGroup !== 'off') {
        this.queueReplyTarget(laneUserId, String(m.message_id));
      }
      if (ambient) {
        this.ambientTriggerIds.add(`${m.chat.id}|${m.message_id}`);
        if (this.ambientTriggerIds.size > 512) {
          const oldest = this.ambientTriggerIds.values().next().value;
          if (oldest !== undefined) this.ambientTriggerIds.delete(oldest);
        }
      } else {
        this.startTypingLoop(
          String(m.chat.id),
          m.is_topic_message === true ? m.message_thread_id : undefined,
        );
      }
      const acceptedConfigVersion = this.configVersion;
      const stagedDiscards: Array<() => Promise<void>> = [];
      const event = await normalizeMessage(m, {
        api: this.requireApi(),
        contextId: String(this.botId),
        overrideText: trigger.text,
        laneUserId,
        stagedDiscards,
        ...(siblings.length > 0 ? { siblings } : {}),
        ...(this.host.media ? { media: this.host.media } : {}),
        ...(this.host.files ? { files: this.host.files } : {}),
      });
      if (this.disposing || this.configVersion !== acceptedConfigVersion
        || ((m.chat.type === 'group' || m.chat.type === 'supergroup')
          && String(m.from.id) !== this.ownerUserId && !this.groupAdmission().allows(m.chat.id))) {
        await this.discardStagedMedia(stagedDiscards);
        return;
      }
      const normalized: IMMessageEvent = {
        ...event,
        invoked: !ambient,
        speaker: {
          id: String(m.from.id),
          name:
            [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || String(m.from.id),
          ...(m.from.username ? { username: m.from.username } : {}),
          isOwner,
        },
        ...(ambient ? { ambient: true } : {}),
        telegramHistoryTrigger: { message_id: m.message_id, date: m.date, media_group_id: m.media_group_id,
          ...(m.reply_to_message ? { reply_to_message: { message_id: m.reply_to_message.message_id } } : {}) },
      };
      if (durableCandidate) {
        if (!normalized.protectedContent && (aggregate ? await this.admitAggregate(normalized, acceptedConfigVersion) : await this.admitInbound(normalized))) return;
        if (this.behaviorOf().replyQuoteGroup !== 'off') this.queueReplyTarget(laneUserId, String(m.message_id));
      }
      this.emitMessage(normalized);
    }
  }

  private async handleCallbackQuery(q: import('./api.js').TgCallbackQuery): Promise<void> {
    const api = this.api;
    if (!api) return;
    const generation = this.configVersion;
    if (await this.groupAdmission().handleCallback(q, api,
      () => !this.disposing && generation === this.configVersion, this.outboundAbortSignal())) return;
    if (this.disposing || generation !== this.configVersion) return;
    const answer = (extra?: Record<string, unknown>): void => {
      void api
        .call('answerCallbackQuery', { callback_query_id: q.id, ...extra })
        .catch(() => undefined);
    };
    const event = parseCallbackQuery(q);
    const question = event?.buttonId.startsWith('aq:') === true;
    const groupQuestionAllowed = !q.message || !['group', 'supergroup'].includes(q.message.chat.type)
      || this.groupAdmission().allows(q.message.chat.id);
    if (question
      ? !groupQuestionAllowed || this.questionRespondents.get(event!.messageId)?.respondent !== String(q.from.id)
        || this.questionRespondents.get(event!.messageId)?.closed === true
      : String(q.from.id) !== this.ownerUserId) {
      answer();
      return;
    }
    if (!event) {
      answer({
        text: (typeof this.opts.expiredCardNotice === 'function' ? this.opts.expiredCardNotice() : this.opts.expiredCardNotice) ?? defaultExpiredCardNotice(),
        show_alert: true,
      });
      if (q.message && !hasLiveCallbackToken(q.message)) {
        void api
          .call('editMessageReplyMarkup', {
            chat_id: q.message.chat.id,
            message_id: q.message.message_id,
            reply_markup: { inline_keyboard: [] },
          })
          .catch(() => undefined);
      }
      return;
    }
    answer();
    if (question) event.actorId = String(q.from.id);
    event.actorIsOwner = String(q.from.id) === this.ownerUserId;
    for (const h of this.cardActionHandlers) {
      try {
        h(event);
      } catch {
      }
    }
  }

  private emitMessage(event: IMMessageEvent): void {
    for (const h of this.messageHandlers) {
      try {
        h(event);
      } catch {
      }
    }
  }

  private emitGroupWindow(
    entry: Omit<TelegramGroupWindowEntry, 'botId'>,
    source?: Pick<TgMessage, 'has_protected_content'>,
  ): void {
    if (source?.has_protected_content === true) return;
    const full: TelegramGroupWindowEntry = { ...entry, botId: String(this.botId) };
    for (const h of this.groupWindowHandlers) {
      try {
        h(full);
      } catch {
      }
    }
  }

  private resolveGroupLane(m: TgMessage): string {
    return encodeLaneUserId(String(m.chat.id), laneThreadIdOf(m));
  }

  private targetOf(userId: string): { chat_id: string; message_thread_id?: number } {
    const lane = decodeLaneUserId(userId);
    if (!lane) return { chat_id: userId };
    if (!lane.threadId) return { chat_id: lane.chatId };
    return { chat_id: lane.chatId, message_thread_id: Number(lane.threadId) };
  }

  private queueReplyTarget(userId: string, messageId: string): void {
    const queue = this.pendingReplyTargets.get(userId) ?? [];
    queue.push({ id: messageId, at: Date.now() });
    while (queue.length > 32) queue.shift();
    this.pendingReplyTargets.set(userId, queue);
  }

  private claimTurnReplyTarget(userId: string): void {
    const queue = this.pendingReplyTargets.get(userId);
    const cutoff = Date.now() - 15 * 60_000;
    while (queue && queue.length > 0 && queue[0].at < cutoff) queue.shift();
    const next = queue?.shift();
    if (queue && queue.length === 0) this.pendingReplyTargets.delete(userId);
    if (next) this.turnReplyTargets.set(userId, { userId, messageId: next.id, spent: false });
    else this.turnReplyTargets.delete(userId);
  }

  private claimTurnReplyTargetIfIdle(userId: string): void {
    const queue = this.pendingReplyTargets.get(userId);
    if (!queue || queue.length === 0) return;
    if (this.hasActiveOutboundTurn(userId)) return;
    const current = this.turnReplyTargets.get(userId);
    if (current !== undefined) {
      if (this.hasActiveStreamRound(userId)) return;
      if (!hasNewerTrigger(queue, current.messageId)) return;
    }
    this.claimTurnReplyTarget(userId);
  }

  private hasActiveStreamRound(userId: string): boolean {
    return (this.activeStreamRounds.get(userId) ?? 0) > 0;
  }

  beginOutboundTurn(userId: string, inputMessageId?: string): string {
    const queue = this.pendingReplyTargets.get(userId);
    if (inputMessageId) {
      const { chatId, messageId } = decodeMessageId(inputMessageId);
      if (chatId !== this.targetOf(userId).chat_id) throw new Error('Telegram input reply route changed');
      const group = decodeLaneUserId(userId) !== null;
      const behavior = this.behaviorOf();
      if ((group ? behavior.replyQuoteGroup : behavior.replyQuoteDm) !== 'off') {
        this.turnReplyTargets.set(userId, { userId, messageId, spent: false });
      } else this.turnReplyTargets.delete(userId);
      if (queue) {
        const remaining = queue.filter(entry => entry.id !== messageId);
        if (remaining.length) this.pendingReplyTargets.set(userId, remaining);
        else this.pendingReplyTargets.delete(userId);
      }
    } else if (queue && queue.length > 0) this.claimTurnReplyTarget(userId);
    const token = randomUUID();
    this.outboundTurns.set(token, { userId, replyTarget: this.turnReplyTargets.get(userId) ?? null });
    this.activeOutboundTurns.set(userId, (this.activeOutboundTurns.get(userId) ?? 0) + 1);
    return token;
  }

  endOutboundTurn(token: string): void {
    const userId = this.outboundTurns.get(token)?.userId;
    if (userId === undefined) return;
    this.outboundTurns.delete(token);
    const next = (this.activeOutboundTurns.get(userId) ?? 0) - 1;
    if (next > 0) this.activeOutboundTurns.set(userId, next);
    else this.activeOutboundTurns.delete(userId);
  }

  private hasActiveOutboundTurn(userId: string): boolean {
    return (this.activeOutboundTurns.get(userId) ?? 0) > 0;
  }

  private clearOutboundTurns(): void {
    this.outboundTurns.clear();
    this.activeOutboundTurns.clear();
  }

  private explicitReplyTargetIn(userId: string, encodedOrNative: string | undefined): string | null | undefined {
    if (encodedOrNative === undefined) return undefined;
    if (/^\d+$/.test(encodedOrNative)) return encodedOrNative;
    return sourceMessageIdIn(String(this.targetOf(userId).chat_id), encodedOrNative);
  }

  private beginStreamRound(userId: string): void {
    this.activeStreamRounds.set(userId, (this.activeStreamRounds.get(userId) ?? 0) + 1);
  }

  private endStreamRound(userId: string): void {
    const next = (this.activeStreamRounds.get(userId) ?? 0) - 1;
    if (next > 0) this.activeStreamRounds.set(userId, next);
    else this.activeStreamRounds.delete(userId);
  }

  private trackStreamRound(userId: string, inner: StreamingTextHandle): StreamingTextHandle {
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      this.endStreamRound(userId);
    };
    const wrapped: StreamingTextHandle = {
      get messageId() {
        return inner.messageId;
      },
      append: (delta) => inner.append(delta),
      replace: (fullText) => inner.replace(fullText),
      finalize: async (finalText) => {
        try {
          await inner.finalize(finalText);
        } finally {
          end();
        }
      },
      close: () => {
        try {
          inner.close();
        } finally {
          end();
        }
      },
      ...(inner.addExtraImageAbsPath
        ? { addExtraImageAbsPath: (absPath: string) => inner.addExtraImageAbsPath?.(absPath) }
        : {}),
    };
    return wrapped;
  }

  private leaseReplyTarget(
    userId: string,
    target: ReplyTarget | null | undefined = this.turnReplyTargets.get(userId),
  ): LeasedReplyTarget {
    if (!target || target.spent) return { params: {}, lease: null };
    return { params: replyParamsFor(target.messageId), lease: target };
  }

  private commitReplyTarget(lease: ReplyTarget | null): void {
    if (!lease) return;
    const keepForAll =
      decodeLaneUserId(lease.userId) !== null && this.behaviorOf().replyQuoteGroup === 'all';
    if (keepForAll) return;
    lease.spent = true;
    if (this.turnReplyTargets.get(lease.userId) === lease) this.turnReplyTargets.delete(lease.userId);
  }


  private requireApi(): TelegramApiClient {
    if (!this.api) throw new Error('telegram api is not connected');
    return this.api;
  }

  private captureOutboundGuard(assertCurrent?: () => void): () => void {
    const api = this.requireApi();
    const generation = this.configVersion;
    const signal = this.outboundAbortSignal();
    return () => {
      assertCurrent?.();
      if (!this.isLiveConnection(api, generation, signal)) {
        throw Object.assign(new Error('Telegram connection changed.'), { code: 'CALLER_CHANGED' });
      }
    };
  }

  private async callSend<T>(
    method: string,
    params: Record<string, unknown>,
    assertCurrent?: () => void,
    rateLimit: RateLimitHandling = 'wait',
  ): Promise<T> {
    const api = this.requireApi();
    const generation = this.configVersion;
    const abortSignal = this.outboundAbortSignal();
    if (typeof params.chat_id === 'string' || typeof params.chat_id === 'number') {
      this.stopTypingLoopsForChat(String(params.chat_id));
    }
    if (rateLimit === 'throw') {
      assertCurrent?.();
      return api.call<T>(method, params);
    }
    return callWithTelegramRateLimitRetry(() => {
      assertCurrent?.();
      return api.call<T>(method, params);
    }, {
      sleep: (ms) => sleep(ms, abortSignal),
      isLive: () => this.isLiveConnection(api, generation, abortSignal),
    });
  }

  private assertRoundStillLive(round: StreamRoundIdentity): void {
    if (this.disposing) throw new Error('telegram round abandoned: instance disposing');
    if (this.configVersion !== round.generation) {
      throw new Error('telegram round abandoned: config generation superseded');
    }
    if (this.api !== round.api) throw new Error('telegram round abandoned: api client replaced');
    if (this.ownerUserId !== round.ownerUserId) {
      throw new Error('telegram round abandoned: owner changed');
    }
    if (this.lifetimeAbort.signal.aborted) {
      throw new Error('telegram round abandoned: lifetime cancelled');
    }
  }

  private resetLifetimeAbort(): void {
    if (!this.lifetimeAbort.signal.aborted) return;
    this.lifetimeAbort = new AbortController();
  }

  private outboundAbortSignal(): AbortSignal {
    const poll = this.pollAbort?.signal;
    if (poll === undefined) return this.lifetimeAbort.signal;
    return AbortSignal.any([poll, this.lifetimeAbort.signal]);
  }

  private isLiveConnection(
    api: TelegramApiClient,
    generation: number,
    abortSignal: AbortSignal,
  ): boolean {
    if (this.disposing) return false;
    if (this.configVersion !== generation) return false;
    if (this.api !== api) return false;
    return !abortSignal.aborted;
  }

  private async sendRichFinal(
    userId: string,
    markdown: string,
    reuseReplyTargetId?: string | null,
    leased?: LeasedReplyTarget,
  ): Promise<string | null> {
    if (this.richSendDisabled || !markdown.trim()) return null;
    const reusing = reuseReplyTargetId !== undefined;
    const { params: replyParams, lease } = reusing
      ? { params: replyParamsFor(reuseReplyTargetId), lease: null }
      : (leased ?? this.leaseReplyTarget(userId));
    try {
      const sent = await this.callSend<TgMessage>('sendRichMessage', {
        ...this.targetOf(userId),
        ...replyParams,
        rich_message: { markdown },
      });
      this.commitReplyTarget(lease);
      this.recordOwnEcho(userId, markdown, sent);
      return encodeMessageId(String(sent.chat.id), String(sent.message_id));
    } catch (err) {
      if (err instanceof TelegramApiError && err.errorCode >= 400 && err.errorCode < 500) {
        if (err.errorCode === 404) {
          this.richSendDisabled = true;
        }
        return null;
      }
      throw err;
    }
  }

  private async sendRenderedChunk(
    userId: string,
    markdownChunk: string,
    reuseReplyTargetId?: string | null,
    opts?: { recordEcho?: boolean; rateLimit?: RateLimitHandling; leased?: LeasedReplyTarget },
  ): Promise<{ messageId: string; imageUrls: string[] }> {
    const target = this.targetOf(userId);
    const reusing = reuseReplyTargetId !== undefined;
    const { params: replyParams, lease } = reusing
      ? { params: replyParamsFor(reuseReplyTargetId), lease: null }
      : (opts?.leased ?? this.leaseReplyTarget(userId));
    const { html, imageUrls } = markdownToTelegramHtml(markdownChunk);
    const sent = await sendTelegramHtmlWithFallback(html, markdownChunk, (text, parseHtml) =>
      this.callSend<TgMessage>('sendMessage', {
        ...target,
        ...replyParams,
        text,
        ...(parseHtml ? { parse_mode: 'HTML' } : {}),
        link_preview_options: LINK_PREVIEW_OPTIONS,
      }, undefined, opts?.rateLimit),
    );
    this.commitReplyTarget(lease);
    if (opts?.recordEcho !== false) {
      this.recordOwnEcho(userId, markdownChunk, sent);
    }
    return {
      messageId: encodeMessageId(String(sent.chat.id), String(sent.message_id)),
      imageUrls,
    };
  }

  private async sendPlainChunked(
    userId: string,
    text: string,
    explicitReplyTargetId?: string | null,
  ): Promise<{ messageId: string }> {
    const target = this.targetOf(userId);
    let firstMessageId = '';
    for (const chunk of chunkTelegramSource(text)) {
      const { params: replyParams, lease } =
        firstMessageId !== ''
          ? { params: {}, lease: null }
          : explicitReplyTargetId !== undefined
            ? { params: replyParamsFor(explicitReplyTargetId), lease: null }
            : this.leaseReplyTarget(userId);
      const sent = await this.callSend<TgMessage>('sendMessage', {
        ...target,
        ...replyParams,
        text: chunk || '…',
        link_preview_options: LINK_PREVIEW_OPTIONS,
      });
      if (!firstMessageId) {
        this.commitReplyTarget(lease);
        firstMessageId = encodeMessageId(String(sent.chat.id), String(sent.message_id));
      }
      this.recordOwnEcho(userId, chunk, sent);
    }
    return { messageId: firstMessageId };
  }

  private async editHtml(
    chatId: string,
    nativeMessageId: string,
    html: string,
    replyMarkup: unknown,
    rateLimit?: RateLimitHandling,
  ): Promise<void> {
    await editTelegramHtmlWithFallback(html, async (text, parseHtml) => {
      await this.callSend('editMessageText', {
        chat_id: chatId,
        message_id: Number(nativeMessageId),
        text,
        ...(parseHtml ? { parse_mode: 'HTML' } : {}),
        link_preview_options: LINK_PREVIEW_OPTIONS,
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      }, undefined, rateLimit);
    });
  }

  private async uploadImages(
    messageId: string,
    imageRefs: string[],
    assertLive?: () => void,
    opts?: { startIndex?: number; onProgress?: (deliveredCount: number) => void },
  ): Promise<void> {
    const api = this.api;
    if (!api || imageRefs.length === 0) return;
    const { chatId, messageId: anchorNativeId } = decodeMessageId(messageId);
    const anchorReply = {
      reply_parameters: {
        message_id: Number(anchorNativeId),
        allow_sending_without_reply: true as const,
      },
    };
    const seen = new Set<string>();
    const absPaths: string[] = [];
    for (const ref of imageRefs) {
      let absPath: string | null = null;
      if (ref.startsWith('abs:')) {
        absPath = ref.slice(4);
      } else if (this.opts.resolveImageUrl) {
        try {
          absPath = this.opts.resolveImageUrl(ref);
        } catch {
          absPath = null;
        }
      }
      if (!absPath || seen.has(absPath)) continue;
      seen.add(absPath);
      absPaths.push(absPath);
    }
    const startIndex = Math.max(0, Math.min(opts?.startIndex ?? 0, absPaths.length));
    const pending = absPaths.slice(startIndex);
    if (pending.length === 0) return;
    let delivered = startIndex;
    const report = (): void => opts?.onProgress?.(delivered);

    if (pending.length === 1) {
      assertLive?.();
      await this.sendSinglePhoto(chatId, pending[0], anchorReply, assertLive);
      delivered += 1;
      report();
      return;
    }
    for (let i = 0; i < pending.length;) {
      const start = i++;
      if (!/\.gif$/i.test(pending[start])) {
        while (i < pending.length && i - start < 10 && !/\.gif$/i.test(pending[i])) i++;
      }
      const group = pending.slice(start, i);
      assertLive?.();
      const outcome =
        group.length > 1 ? await this.sendPhotoAlbum(chatId, group, anchorReply) : 'rejected';
      if (outcome === 'uncertain') {
        delivered += group.length;
        report();
        continue;
      }
      if (outcome === 'rejected') {
        for (const absPath of group) {
          assertLive?.();
          await this.sendSinglePhoto(chatId, absPath, anchorReply, assertLive);
          delivered += 1;
          report();
        }
        continue;
      }
      delivered += group.length;
      report();
    }
  }

  private behaviorOf(): TelegramBehaviorConfig {
    try {
      return this.opts.behavior?.() ?? TELEGRAM_DEFAULT_BEHAVIOR;
    } catch {
      return TELEGRAM_DEFAULT_BEHAVIOR;
    }
  }

  private startTypingLoop(chatId: string, messageThreadId?: number): void {
    const key = `${chatId}:${messageThreadId ?? ''}`;
    const existing = this.typingLoops.get(key);
    if (existing) {
      existing.startedAt = Date.now();
      return;
    }
    this.sendTypingAction(chatId, messageThreadId);
    const timer = setInterval(() => {
      const loop = this.typingLoops.get(key);
      if (!loop || Date.now() - loop.startedAt > TYPING_LOOP_MAX_MS || this.disposing) {
        this.stopTypingLoop(key);
        return;
      }
      this.sendTypingAction(chatId, messageThreadId);
    }, TYPING_REFRESH_MS);
    this.typingLoops.set(key, { timer, startedAt: Date.now() });
  }

  private stopTypingLoop(key: string): void {
    const loop = this.typingLoops.get(key);
    if (!loop) return;
    clearInterval(loop.timer);
    this.typingLoops.delete(key);
  }

  private stopTypingLoopsForChat(chatId: string): void {
    for (const key of [...this.typingLoops.keys()]) {
      if (key.startsWith(`${chatId}:`)) this.stopTypingLoop(key);
    }
  }

  private clearAllTypingLoops(): void {
    for (const key of [...this.typingLoops.keys()]) this.stopTypingLoop(key);
  }

  private sendTypingAction(chatId: string, messageThreadId?: number): void {
    const api = this.api;
    if (!api) return;
    void api
      .call('sendChatAction', {
        chat_id: chatId,
        action: 'typing',
        ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
      })
      .catch(() => {
      });
  }

  private async sendSinglePhoto(
    chatId: string,
    absPath: string,
    anchorReply?: { reply_parameters: { message_id: number; allow_sending_without_reply: true } },
    assertLive?: () => void,
  ): Promise<void> {
    const api = this.api;
    if (!api) return;
    try {
      const form = new FormData();
      form.set('chat_id', chatId);
      if (anchorReply) form.set('reply_parameters', JSON.stringify(anchorReply.reply_parameters));
      await uploadLocalMedia(api, form, absPath, path.basename(absPath), 'photo', assertLive);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`telegram image upload failed: ${msg}`);
    }
  }

  private async sendPhotoAlbum(
    chatId: string,
    absPaths: string[],
    anchorReply?: { reply_parameters: { message_id: number; allow_sending_without_reply: true } },
  ): Promise<'sent' | 'rejected' | 'uncertain'> {
    const api = this.api;
    if (!api) return 'uncertain';

    let form: FormData;
    try {
      form = new FormData();
      form.set('chat_id', chatId);
      if (anchorReply) form.set('reply_parameters', JSON.stringify(anchorReply.reply_parameters));
      form.set(
        'media',
        JSON.stringify(absPaths.map((_, i) => ({ type: 'photo', media: `attach://photo${i}` }))),
      );
      if (absPaths.some(file => fs.statSync(file, { bigint: true }).size > BigInt(10 * 1024 * 1024))) return 'rejected';
      absPaths.forEach((absPath, i) => {
        form.set(`photo${i}`, new Blob([fs.readFileSync(absPath)]), path.basename(absPath));
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`telegram album assembly failed before send, fallback to singles: ${msg}`);
      return 'rejected';
    }

    try {
      await api.callForm('sendMediaGroup', form);
      return 'sent';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof TelegramApiError && err.errorCode === 400) {
        this.log.warn(`telegram album rejected (400), fallback to singles: ${msg}`);
        return 'rejected';
      }
      this.log.warn(`telegram album upload outcome unknown, not resending: ${msg}`);
      return 'uncertain';
    }
  }

  private recordOwnEcho(
    userId: string,
    text: string,
    sent: TgMessage,
    fileNames?: string[],
  ): void {
    this.trackOwnMessageId(String(sent.chat.id), String(sent.message_id));
    const lane = decodeLaneUserId(userId);
    if (!lane) return;
    this.emitGroupWindow({
      chatId: lane.chatId,
      threadId: lane.threadId,
      messageId: String(sent.message_id),
      chatName: sent.chat.title ?? null,
      author: { name: this.botName, isBot: true },
      text,
      ...(fileNames && fileNames.length > 0 ? { fileNames } : {}),
      sentAt: sent.date * 1000,
    }, sent);
  }

  private removeDisconnectSecrets(): boolean {
    const keys = [
      TOKEN_SECRET_KEY,
      OWNER_USER_ID_SECRET_KEY,
      LEGACY_RUNTIME_ACTIVE_SECRET_KEY,
      UPDATES_OFFSET_SECRET_KEY,
    ].map((name) => {
      const key = this.secretKey(name);
      return { key, previous: this.secretReadResult(key) };
    });
    let attempted = 0;
    const removed = keys.every(({ key }) => {
      attempted += 1;
      return removeTelegramSecret(this.host.secrets, key);
    });
    if (removed && removeTelegramSecret(this.host.secrets, this.secretKey(OFFLINE_SECRET_KEY))) {
      return true;
    }

    if (this.ensureOfflineOrRemoveToken()) {
      for (const { key, previous } of keys.slice(0, attempted).reverse()) {
        if (previous.kind === 'error') break;
        if (previous.kind === 'missing') continue;
        const current = this.secretReadResult(key);
        if (current.kind === 'value' && current.value === previous.value) continue;
        if (!this.restoreSecret(key, previous.value)) break;
      }
    }
    return false;
  }

  private restoreSecret(key: string, previousValue: string | null): boolean {
    if (previousValue === null) {
      this.host.secrets.remove(key);
      return this.secretReadResult(key).kind === 'missing';
    }
    if (!this.host.secrets.write(key, previousValue)) return false;
    const restored = this.secretReadResult(key);
    return restored.kind === 'value' && restored.value === previousValue;
  }

  private async rollbackConfigOrFailClosed(
    previousToken: string | null,
    previousOwnerUserId: string | null,
    previousRuntimeOwnerUserId: string,
  ): Promise<boolean> {
    const tokenRestored = this.restoreSecret(this.secretKey(TOKEN_SECRET_KEY), previousToken);
    const ownerRestored = this.restoreSecret(this.secretKey(OWNER_USER_ID_SECRET_KEY), previousOwnerUserId);
    this.ownerUserId = previousOwnerUserId?.trim() || previousRuntimeOwnerUserId;
    if (tokenRestored && ownerRestored) return true;

    this.configVersion += 1;
    this.questionRespondents.clear();
    this.clearAllTypingLoops();
    this.pendingReplyTargets.clear();
    this.turnReplyTargets.clear();
    this.clearOutboundTurns();
    await this.stopPolling();
    this.ensureOfflineOrRemoveToken();
    this.setStatus({ kind: 'error', reason: secretWriteFailedReason(), code: 'secret-unavailable' });
    return false;
  }

  private ensureOfflineOrRemoveToken(): boolean {
    const offlineKey = this.secretKey(OFFLINE_SECRET_KEY);
    if (this.offlineFlagState() === 'set' || this.restoreSecret(offlineKey, '1')) return true;

    if (!removeTelegramSecret(this.host.secrets, this.secretKey(TOKEN_SECRET_KEY))) {
      this.log.warn('telegram rollback failed and no durable offline guard could be confirmed');
    }
    return false;
  }

  private readPersistedOffset(): number {
    const raw = this.host.secrets.read(this.secretKey(UPDATES_OFFSET_SECRET_KEY));
    if (!raw) return 0;
    const separator = raw.indexOf(':');
    if (separator <= 0) return 0;
    if (raw.slice(0, separator) !== String(this.botId)) return 0;
    const n = Number(raw.slice(separator + 1));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  private persistOffset(offset: number): void {
    try {
      if (!this.host.secrets.isAvailable()) return;
      this.host.secrets.write(this.secretKey(UPDATES_OFFSET_SECRET_KEY), `${this.botId}:${offset}`);
    } catch {
    }
  }

  private async withPollRequestAbort<T>(
    mainSignal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const reqAbort = new AbortController();
    this.pollRequestAbort = reqAbort;
    const onMainAbort = () => reqAbort.abort();
    if (mainSignal.aborted) reqAbort.abort();
    else mainSignal.addEventListener('abort', onMainAbort, { once: true });
    try {
      return await run(reqAbort.signal);
    } finally {
      mainSignal.removeEventListener('abort', onMainAbort);
      if (this.pollRequestAbort === reqAbort) this.pollRequestAbort = null;
    }
  }

  private cappedOffset(generation = this.configVersion): number {
    let floor = Number.POSITIVE_INFINITY;
    for (const album of this.albumsInFlight) {
      floor = Math.min(floor, album.firstUpdateId);
    }
    for (const burst of this.forwardBurstsInFlight) {
      floor = Math.min(floor, burst.firstUpdateId);
    }
    for (const entry of this.inflightUpdates.values()) {
      if (entry.generation === generation) floor = Math.min(floor, entry.updateId);
    }
    return Math.min(this.lastSeenOffset, floor);
  }

  private persistOffsetCapped(): void {
    this.persistOffset(this.cappedOffset());
  }

  private onOffsetFloorReleased(generation: number): void {
    if (this.disposing || this.configVersion !== generation) return;
    this.persistOffsetCapped();
    this.pollRequestAbort?.abort();
  }

  private maybeSendStrangerNotice(
    userId: string,
    chatId: string,
    replyToMessageId: number,
    opts: { messageThreadId?: number } = {},
  ): void {
    const now = Date.now();
    const last = this.strangerNoticeAt.get(userId) ?? 0;
    if (now - last < STRANGER_NOTICE_COOLDOWN_MS) return;
    this.strangerNoticeAt.set(userId, now);
    if (this.strangerNoticeAt.size > 500) {
      const oldest = this.strangerNoticeAt.keys().next().value;
      if (oldest !== undefined) this.strangerNoticeAt.delete(oldest);
    }
    const api = this.api;
    if (!api) return;
    void api
      .call('sendMessage', {
        chat_id: chatId,
        text: this.opts.strangerNotice?.trim() || DEFAULT_STRANGER_NOTICE,
        reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true },
        ...(opts.messageThreadId !== undefined
          ? { message_thread_id: opts.messageThreadId }
          : {}),
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(`stranger notice failed (non-fatal): ${msg}`);
      });
  }


  private async sendOwnerNoticeWithTimeout(
    userId: string,
    phase: OwnerNoticePhase,
    timeoutMs: number,
    isCurrent?: () => boolean,
    assertWritable?: () => void,
  ): Promise<boolean> {
    if (!userId || !this.api) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        (async () => {
          if (isCurrent && !isCurrent()) return false;
          const text = this.resolveOwnerNoticeText(phase);
          await this.callSend('sendMessage', { chat_id: userId, text }, assertWritable);
          return true;
        })().catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log.warn(`telegram owner ${phase} notice failed: ${msg}`);
          return false;
        }),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private resolveOwnerNoticeText(phase: OwnerNoticePhase): string {
    const configured = this.opts.ownerNoticeText;
    const text = typeof configured === 'function' ? configured(phase) : configured?.[phase];
    return text?.trim() || DEFAULT_OWNER_NOTICES[phase];
  }

  private setStatus(s: IMStatus): void {
    this.status = s;
    if (this.opts.ipc !== false) {
      this.host.ipc.broadcast('telegramBot:status-change', {
        status: s,
        botUsername: this.botUsername || null,
      });
    }
    for (const h of this.statusHandlers) {
      try {
        h(s);
      } catch {
      }
    }
  }
}

export function createTelegramIM(host: IMHost, opts?: TelegramIMOptions): TelegramIM {
  return new TelegramIM(host, opts);
}

export type { TelegramGroupWindowEntry } from './inbound.js';

function groupMessageLink(chatId: string, messageId: string | null): string | null {
  if (messageId === null || !chatId.startsWith('-100')) return null;
  const internal = chatId.slice(4);
  if (!/^\d+$/.test(internal) || !/^\d+$/.test(messageId)) return null;
  return `https://t.me/c/${internal}/${messageId}`;
}

function mapConnectErrorToStatus(err: unknown): IMStatus {
  if (err instanceof TelegramApiError) {
    if (err.errorCode === 401 || err.errorCode === 404) {
      return { kind: 'error', reason: 'invalid token', code: 'invalid-token' };
    }
    return { kind: 'error', reason: `telegram api ${err.errorCode}`, code: 'provider-api' };
  }
  return { kind: 'error', reason: 'network unreachable', code: 'network' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function botIdFromToken(token: string): number {
  const separator = token.indexOf(':');
  if (separator <= 0) return 0;
  const n = Number(token.slice(0, separator));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal?.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
