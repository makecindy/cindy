import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";

import {
  DWClient,
  TOPIC_CARD,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";

import { socketClosed, TransportDrain, type DrainableClient } from "../createIM.js";
import { BaseIM } from "../BaseIM.js";
import { ConnectionRetry } from "../connectionRetry.js";
import { sendTextChunks } from "../sendTextChunks.js";
import { splitMarkdownForCards } from "../feishu/cardSplit.js";
import type { ImFinalOutput, RichChannelIM } from "../channelIM.js";
import { tt } from "../transportText.js";
import { commandReference, referencedCommandFilename, withCommandReference } from "../verbatim.js";
import type {
  IMAttachment,
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from "../types.js";
import { stripXdtForStreaming } from "../xdtRefs.js";
import {
  DingTalkApiClient,
  MAX_DINGTALK_FILE_BYTES,
  MAX_DINGTALK_IMAGE_BYTES,
  type DingTalkFetch,
  type DingTalkOutboundTarget,
} from "./api.js";
import {
  AI_CARD_CONTENT_KEY,
  aiCardParams,
  cardChoiceOptions,
  cardMarkdown,
  matchTextChoice,
  newOutTrackId,
  normalizeCardMarkdown,
  parseCardCallback,
  questionAnswerOf,
  questionCardParams,
  questionCardExpired,
  questionCardResolved,
  questionCardText,
  resolveDingTalkCardTemplates,
  textChoicePrompt,
  type DingTalkCardTemplates,
} from "./cards.js";
import { decodeLaneUserId, encodeLaneUserId } from "./codec.js";
import {
  imageAttachment,
  parseInboundContent,
  parseInboundEnvelope,
  type DingTalkInboundEnvelope,
  type DingTalkInboundFile,
} from "./inbound.js";
import { DingTalkFileError, readDingTalkOutboundFile } from "./media.js";
import {
  collectRemoteMarkdownImages,
  replaceUploadedRemoteImages,
} from "./outbound.js";

const APP_KEY_SECRET = "dingtalk-bot-app-key";
const APP_SECRET_SECRET = "dingtalk-bot-app-secret";
const OWNER_USER_ID_SECRET = "dingtalk-bot-owner-user-id";
const DEDUP_TTL_MS = 5 * 60 * 1_000;
const DEDUP_CAPACITY = 2_048;
const STATUS_POLL_MS = 2_000;
const INTERACTION_TIMEOUT_MS = 30 * 60 * 1_000;
const OUTBOUND_CHUNK_SIZE = 3_500;
const MAX_OUTBOUND_IMAGES = 4;
const AI_CARD_MAX_CHARS = 5_000;
const AI_CARD_SPLIT_CHARS = 4_000;
const STREAM_THROTTLE_MS = 1_000;
const STREAM_UNCLAIMED_CLOSE_GRACE_MS = 5_000;
const MAX_CARD_RECORDS = 256;
const CONNECTION_ERROR_CODES = [
  "DINGTALK_AUTH_FAILED",
  "DINGTALK_NETWORK_FAILED",
  "DINGTALK_STREAM_CONNECTION_FAILED",
] as const;

type MessageHandler = (event: IMMessageEvent) => void;
type StatusHandler = (status: IMStatus) => void;
type CardActionHandler = (event: IMCardActionEvent) => void;
type DingTalkConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

export interface DingTalkStreamClient extends DrainableClient {
  readonly connected: boolean;
  readonly registered: boolean;
  readonly config: { autoReconnect?: boolean };
  registerCallbackListener(
    topic: string,
    callback: (message: DWClientDownStream) => void,
  ): DingTalkStreamClient;
  connect(): Promise<void>;
  waitForRegistration?(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, result: unknown): void;
}

type DingTalkLease = {
  signal: AbortSignal;
  assertCurrent(): void;
  reserveCredential?(identity: string | null): () => void;
};
export interface DingTalkIMOptions {
  captureOwnership?(bot: string): DingTalkLease;
  secretKeyPrefix?: string;
  ipc?: boolean;
  fetcher?: DingTalkFetch;
  clientFactory?: (credentials: {
    appKey: string;
    appSecret: string;
  }) => DingTalkStreamClient;
  cardTemplates?: Partial<DingTalkCardTemplates>;
}

export interface DingTalkPublicState {
  status: IMStatus;
  appKey: string | null;
  hasSecret: boolean;
  ownerUserId: string | null;
}

interface Credentials {
  appKey: string;
  appSecret: string;
}

interface PendingReply<T = unknown> {
  parse(text: string, isOwner?: boolean): T | null;
  resolve(value: T): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface CardSendChunk {
  markdown: boolean;
  content: string;
}

interface PendingCardUpdate {
  spec: InteractiveCardSpec;
  chunks: CardSendChunk[];
  sentAny: boolean;
}

interface CardRecord {
  mode: "question" | "ai" | "text";
  lane: string;
  replyLane: string;
  chatId: string;
  target: DingTalkOutboundTarget;
  questionId: string | null;
  ownerDmNote: string | null;
  commandReference: string | null;
  deliveredToOwnerDm: boolean;
  questionRespondentId: string | null;
  spec: InteractiveCardSpec;
  closed: boolean;
  pendingSend?: {
    key: string;
    chunks: CardSendChunk[];
  };
  pendingUpdate?: PendingCardUpdate;
}

interface StreamState {
  userId: string;
  api: DingTalkApiClient;
  outTrackId: string;
  buffer: string;
  sent: string;
  inputing: boolean;
  extraImageAbsPaths: string[];
  timer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  finalized: boolean;
  closed: boolean;
  tail: Promise<void>;
}

export class DingTalkIM extends BaseIM implements RichChannelIM {
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly targetByUserId = new Map<string, DingTalkOutboundTarget>();
  private readonly drain = new TransportDrain();
  private readonly laneQueues = new Map<string, Promise<void>>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly pendingReplies = new Map<string, PendingReply>();
  private readonly cardActionHandlers = new Set<CardActionHandler>();
  private readonly cardRecords = new Map<string, CardRecord>();
  private readonly textChoices = new Map<string, string>();
  private readonly streams = new Map<string, StreamState>();
  private readonly templates: DingTalkCardTemplates;
  private cardsUnavailable = false;

  private status: IMStatus = { kind: "idle" };
  private client: DingTalkStreamClient | null = null;
  private connectionOwnership?: { appKey: string; lease: DingTalkLease };
  private releaseLeaseListener?: () => void;
  private api: DingTalkApiClient | null = null;
  private appKey = "";
  private ownerUserId = "";
  private connectionVersion = 0;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private readonly connectionRetry = new ConnectionRetry();

  constructor(
    host: IMHost,
    private readonly options: DingTalkIMOptions = {},
  ) {
    super("dingtalk", host);
    this.templates = resolveDingTalkCardTemplates(options.cardTemplates);
  }

  initStrict() { return this.init(true); }

  async init(strict = false): Promise<void> {
    this.drain.start(strict);
    const credentials = this.readCredentials();
    this.ownerUserId =
      this.host.secrets.read(this.key(OWNER_USER_ID_SECRET))?.trim() ?? "";
    if (!credentials) {
      if (strict) await this.drain.waitForPrevious(this.client);
      this.setStatus({ kind: "idle" });
      return;
    }
    try {
      await this.connect(credentials, false, undefined, strict);
    } catch (error) {
      if (strict) throw error;
    }
  }

  async dispose(strict = false): Promise<void> {
    if (strict) return this.drain.finish(() => this.stopTransport());
    this.stopTransport();
  }

  private stopTransport() {
    this.releaseLeaseListener?.();
    this.releaseLeaseListener = undefined;
    this.connectionOwnership = undefined;
    this.connectionRetry.reset();
    this.connectionVersion += 1;
    this.stopStatusMonitor();
    if (this.client) this.drain.retire(this.client);
    this.client = null;
    this.api?.close();
    this.api = null;
    this.targetByUserId.clear();
    this.laneQueues.clear();
    this.seenMessageIds.clear();
    this.clearCardState();
    this.rejectPendingReplies("DINGTALK_DISCONNECTED");
    this.setStatus({ kind: "idle" });
  }

  private key(base: string): string {
    return `${this.options.secretKeyPrefix ?? ""}${base}`;
  }

  getOwnerUserId(): string {
    return this.ownerUserId;
  }

  presetOwnerUserId(ownerUserId: string): boolean {
    const next = ownerUserId.trim();
    if (!next) return false;
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET), next)) return false;
    this.ownerUserId = next;
    return true;
  }

  saveCredentials(credentials: {
    appKey: string;
    appSecret: string;
  }): Promise<DingTalkPublicState> {
    const appKey = credentials.appKey.trim();
    const appSecret = credentials.appSecret.trim();
    if (!appKey || !appSecret || appKey.length > 256 || appSecret.length > 512) {
      throw new Error("[INVALID_PAYLOAD] appKey and appSecret required");
    }
    return this.runInAccountScope(() => this.saveAndConnect({ appKey, appSecret }));
  }

  clearCredentials(): Promise<void> {
    return this.clearAndDisconnect();
  }

  registerIpc(): void {
    if (this.options.ipc === false) return;
    this.host.ipc.handle("dingtalkBot:get-state", () => this.getPublicState());
    this.host.ipc.handle("dingtalkBot:save", async (payload) => {
      const record = isRecord(payload) ? payload : {};
      const appKey =
        typeof record.appKey === "string" ? record.appKey.trim() : "";
      const appSecret =
        typeof record.appSecret === "string" ? record.appSecret.trim() : "";
      if (
        !appKey ||
        !appSecret ||
        appKey.length > 256 ||
        appSecret.length > 512
      ) {
        throw new Error("[INVALID_PAYLOAD] appKey and appSecret required");
      }
      return this.runInAccountScope(() =>
        this.saveAndConnect({ appKey, appSecret }),
      );
    });
    this.host.ipc.handle("dingtalkBot:reconnect", async () => {
      return this.runInAccountScope(async () => {
        const credentials = this.readCredentials();
        if (!credentials) throw new Error("DINGTALK_CREDENTIALS_MISSING");
        await this.connect(credentials);
        return this.getPublicState();
      });
    });
    this.host.ipc.handle("dingtalkBot:clear", async () => {
      await this.clearAndDisconnect();
      return { ok: true };
    });
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onCardAction(handler: CardActionHandler): () => void {
    this.cardActionHandlers.add(handler);
    return () => this.cardActionHandlers.delete(handler);
  }

  getStatus(): IMStatus {
    return this.status;
  }

  getPublicState(): DingTalkPublicState {
    const credentials = this.readCredentials();
    return {
      status: this.status,
      appKey: credentials?.appKey ?? null,
      hasSecret: Boolean(credentials),
      ownerUserId: this.host.secrets.read(this.key(OWNER_USER_ID_SECRET))?.trim() || null,
    };
  }

  async sendText(
    userId: string,
    text: string,
    opts?: NonNullable<Parameters<RichChannelIM["sendText"]>[2]> & { assertCurrent?: () => void },
  ): Promise<{ messageId: string }> {
    const api = this.requireApi();
    const target = this.resolveTarget(userId);
    const chunks = chunkText(text);
    const assertDelivery = () => {
      opts?.assertCurrent?.();
      if (this.api !== api) throw new Error("DINGTALK_NOT_CONNECTED");
    };
    await sendTextChunks(chunks, (chunk) => api.sendText(target, chunk, assertDelivery));
    return { messageId: `out:${Date.now().toString(36)}` };
  }

  async sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: Parameters<DingTalkIM["sendText"]>[2],
  ): Promise<{ messageId: string }> {
    const text = markdown.trim();
    const chunks = hasSupportedMarkdown(text) ? chunkMarkdownText(text) : null;
    if (!chunks) return this.sendText(userId, markdown, opts);
    const api = this.requireApi();
    const target = this.resolveTarget(userId);
    const assertDelivery = () => {
      opts?.assertCurrent?.();
      if (this.api !== api) throw new Error("DINGTALK_NOT_CONNECTED");
    };
    await sendTextChunks(chunks, (chunk) => api.sendMarkdown(target, chunk, assertDelivery));
    return { messageId: `out:${Date.now().toString(36)}` };
  }

  async sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: { threadTs?: string; deliveryCurrent?: () => boolean },
  ): Promise<SendFileResult> {
    let uploaded = false;
    try {
      const api = this.requireApi();
      const target = this.resolveTarget(userId);
      const current = () => this.api === api && (opts?.deliveryCurrent?.() ?? true);
      const assertDelivery = () => {
        if (!current()) throw new Error("DINGTALK_NOT_CONNECTED");
      };
      const file = await readDingTalkOutboundFile(absPath, displayName);
      if (!current()) return { ok: false, reason: "SEND_FAIL" };
      const messageId = `file:${randomUUID()}`;
      if (file.kind === "image") {
        const mediaId = await api.uploadImage(file.bytes, file.filename);
        uploaded = true;
        await api.sendMessage(target, "sampleImageMsg", { photoURL: `@${mediaId}` }, assertDelivery);
        return { ok: true, messageId };
      }
      if (file.kind === "video" || file.kind === "voice") {
        try {
          const mediaId = withMediaPrefix(await api.uploadMedia(file.kind, file.bytes, file.filename, file.mimeType));
          uploaded = true;
          await api.sendMessage(target, file.kind === "video" ? "sampleVideo" : "sampleAudio", file.kind === "video"
            ? { duration: String(file.durationMs), videoMediaId: mediaId, videoType: file.fileType, picMediaId: "" }
            : { mediaId, duration: String(file.durationMs) }, assertDelivery);
          return { ok: true, messageId };
        } catch (error) {
          if (!current()) throw error;
          this.log.warn(`dingtalk native ${file.kind} send failed; sending as a file`);
        }
      }
      const mediaId = withMediaPrefix(await api.uploadMedia("file", file.bytes, file.filename, "application/octet-stream"));
      uploaded = true;
      await api.sendMessage(target, "sampleFile", { mediaId, fileName: file.filename, fileType: file.fileType }, assertDelivery);
      return { ok: true, messageId };
    } catch (error) {
      if (error instanceof DingTalkFileError) return { ok: false, reason: error.code };
      if (!(error instanceof Error && error.message === "DINGTALK_NOT_CONNECTED")) {
        this.log.warn(`dingtalk file send failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { ok: false, reason: uploaded ? "SEND_FAIL" : "UPLOAD_FAIL" };
    }
  }

  routesOwnerDmCard(userId: string): boolean {
    return Boolean(this.ownerUserId && decodeLaneUserId(userId));
  }

  async sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: Parameters<RichChannelIM["sendInteractiveCard"]>[2],
  ): Promise<{ messageId: string }> {
    const api = this.requireApi();
    const lane = decodeLaneUserId(userId);
    const deliveredToOwnerDm = Boolean(opts?.deliverToOwnerDm && lane && this.ownerUserId);
    const replyLane = deliveredToOwnerDm ? this.ownerUserId : userId;
    const ownerDmNote = deliveredToOwnerDm && opts?.ownerDmNote?.trim() ? opts.ownerDmNote.trim() : null;
    const reference = spec.verbatim && spec.verbatim.full !== spec.verbatim.text ? commandReference(randomUUID()) : null;
    const visible = withCardContext(spec, ownerDmNote, reference);
    const record: Omit<CardRecord, "mode" | "questionId"> = {
      lane: userId,
      replyLane,
      chatId: lane?.conversationId ?? userId,
      target: this.resolveTarget(replyLane),
      ownerDmNote,
      commandReference: reference,
      deliveredToOwnerDm,
      questionRespondentId: opts?.questionRespondentId?.trim() || null,
      spec: visible,
      closed: false,
    };
    const ownerUserId = this.ownerUserId;
    const assertDelivery = () => {
      if (this.api !== api || this.ownerUserId !== ownerUserId) throw new Error("DINGTALK_NOT_CONNECTED");
    };
    if (reference) await this.sendCompleteCommand(api, record.target, visible, reference, assertDelivery);
    const options = cardChoiceOptions(visible);
    let bodySent = false;
    if (visible.buttons.length > 0 && options && this.templates.question && !this.cardsUnavailable) {
      const outTrackId = newOutTrackId("q");
      const questionId = `q_${randomUUID().replace(/-/g, "")}`;
      try {
        const text = questionCardText(visible);
        if (text.overflow) {
          await this.sendMarkdownTo(api, record.target, text.overflow, assertDelivery);
          bodySent = true;
        }
        await api.createAndDeliverCard(record.target, {
          templateId: this.templates.question,
          outTrackId,
          params: questionCardParams({ questionId, title: text.title, desc: text.desc, options }),
          callback: true,
        }, assertDelivery);
        this.rememberCard(outTrackId, { ...record, mode: "question", questionId });
        return { messageId: outTrackId };
      } catch (error) {
        assertDelivery();
        this.noteCardFailure(error);
      }
    }
    const sendKey = visible.buttons.length === 0 && !reference
      ? `${replyLane}\0${record.target.kind}:${record.target.id}\0${cardMarkdown(visible)}`
      : null;
    if (sendKey) {
      const pending = this.findPendingCardSend(sendKey);
      if (pending) {
        await this.sendCardChunks(api, pending.record.target, pending.chunks, assertDelivery);
        pending.record.pendingSend = undefined;
        pending.record.spec = visible;
        return { messageId: pending.messageId };
      }
    }
    if (visible.buttons.length === 0 && this.templates.ai && !this.cardsUnavailable) {
      const markdown = cardMarkdown(visible);
      const { head, tailChunks } = fitsAiCard(markdown) ? { head: markdown, tailChunks: [] } : splitAiCardMarkdown(markdown);
      if (head) {
        const outTrackId = newOutTrackId("ai");
        let delivered = false;
        try {
          await api.createAndDeliverCard(record.target, {
            templateId: this.templates.ai,
            outTrackId,
            params: aiCardParams(cardContent(head), "finished"),
            callback: false,
          }, assertDelivery);
          delivered = true;
        } catch (error) {
          assertDelivery();
          this.noteCardFailure(error);
        }
        if (delivered) {
          const pendingChunks = tailChunks.slice();
          const saved: CardRecord = {
            ...record,
            mode: pendingChunks.length > 0 ? "text" : "ai",
            questionId: null,
            ...(pendingChunks.length > 0 && sendKey ? { pendingSend: { key: sendKey, chunks: pendingChunks } } : {}),
          };
          this.rememberCard(outTrackId, saved);
          if (pendingChunks.length > 0) {
            await this.sendCardChunks(api, record.target, pendingChunks, assertDelivery);
            saved.pendingSend = undefined;
            saved.spec = visible;
          }
          return { messageId: outTrackId };
        }
      }
    }
    const messageId = newOutTrackId("t");
    if (visible.buttons.length === 0) {
      const pendingChunks = buildCardChunks(cardMarkdown(visible));
      const saved: CardRecord = {
        ...record,
        mode: "text",
        questionId: null,
        ...(pendingChunks.length > 0 && sendKey ? { pendingSend: { key: sendKey, chunks: pendingChunks } } : {}),
      };
      let remembered = false;
      await this.sendCardChunks(api, record.target, pendingChunks, assertDelivery, () => {
        if (!remembered) {
          remembered = true;
          this.rememberCard(messageId, saved);
        }
      });
      saved.pendingSend = undefined;
      if (!remembered) this.rememberCard(messageId, saved);
      return { messageId };
    }
    await this.sendMarkdownTo(api, record.target, textChoicePrompt(bodySent ? { ...visible, body: "" } : visible), assertDelivery);
    this.rememberCard(messageId, { ...record, mode: "text", questionId: null });
    this.textChoices.set(replyLane, messageId);
    return { messageId };
  }

  async updateInteractiveCard(
    messageId: string,
    spec: InteractiveCardSpec,
    opts?: { questionRespondentId?: string; questionClosed?: boolean },
  ): Promise<void> {
    const record = this.cardRecords.get(messageId);
    const api = this.api;
    if (!record || !api) return;
    const previous = record.spec;
    const visible = withCardContext(spec, record.ownerDmNote, record.commandReference);
    if (opts?.questionRespondentId !== undefined) {
      record.questionRespondentId = opts.questionRespondentId.trim() || null;
    }
    const closing = visible.buttons.length === 0 || opts?.questionClosed === true;
    const commit = (mode?: CardRecord["mode"]) => {
      if (mode) record.mode = mode;
      record.spec = visible;
      record.pendingUpdate = undefined;
      if (closing) {
        record.closed = true;
        if (this.textChoices.get(record.replyLane) === messageId) this.textChoices.delete(record.replyLane);
      }
    };
    if (record.mode === "question") {
      const text = questionCardText(visible);
      const options = cardChoiceOptions(visible);
      try {
        await api.updateCard(messageId, closing || !options
          ? questionCardResolved(opts?.questionClosed && visible.buttons.length > 0 ? "expired" : "submitted", text.title, text.desc)
          : questionCardParams({ questionId: record.questionId ?? messageId, title: text.title, desc: text.desc, options }));
        commit();
        return;
      } catch (error) {
        this.log.warn(`dingtalk question card update failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!closing) record.mode = "text";
      }
    } else if (record.mode === "ai" && !record.pendingUpdate?.sentAny) {
      const markdown = cardMarkdown(visible);
      if (fitsAiCard(markdown)) {
        try {
          await api.updateCard(messageId, aiCardParams(cardContent(markdown), "finished"));
          commit();
          return;
        } catch (error) {
          this.log.warn(`dingtalk card update failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    let pending: PendingCardUpdate | undefined;
    if (closing && record.pendingUpdate && sameCardSpec(record.pendingUpdate.spec, visible)) {
      pending = record.pendingUpdate;
    } else if (closing && record.pendingUpdate && isSpecExtension(record.pendingUpdate.spec, visible)) {
      const extra = changedTail(record.pendingUpdate.spec, visible);
      if (extra) record.pendingUpdate.chunks.push(...buildCardChunks(extra));
      record.pendingUpdate.spec = visible;
      pending = record.pendingUpdate;
    } else {
      const notice = closing ? changedTail(previous, visible) : textChoicePrompt(visible);
      const chunks = notice && (closing || notice !== textChoicePrompt(previous)) ? buildCardChunks(notice) : [];
      pending = chunks.length > 0 ? { spec: visible, chunks, sentAny: false } : undefined;
      record.pendingUpdate = pending;
    }
    if (pending && pending.chunks.length > 0) {
      await this.sendCardChunks(api, record.target, pending.chunks, undefined, () => {
        pending.sentAny = true;
        if (record.mode === "ai") record.mode = "text";
      });
    }
    commit(record.mode === "ai" ? "text" : undefined);
    if (!closing && record.mode === "text") this.textChoices.set(record.replyLane, messageId);
  }

  async patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    const stream = this.streams.get(messageId);
    if (stream && !stream.finalized) {
      stream.buffer = markdown;
      this.flushStream(stream);
      await stream.tail;
      return;
    }
    await this.updateInteractiveCard(messageId, { body: markdown, buttons: [] });
  }

  async startStreamingText(
    userId: string,
    initial?: string,
  ): Promise<StreamingTextHandle> {
    const api = this.requireApi();
    const target = this.resolveTarget(userId);
    let state: StreamState | null = null;
    if (this.templates.ai && !this.cardsUnavailable) {
      const outTrackId = newOutTrackId("ai");
      const preview = cardContent(stripXdtForStreaming(initial ?? "").trim()
        || tt("imBot.text.transport.dingtalk.thinking", "思考中…"));
      try {
        await api.createAndDeliverCard(target, {
          templateId: this.templates.ai,
          outTrackId,
          params: aiCardParams(preview, "processing"),
          callback: false,
        });
        state = {
          userId, api, outTrackId, buffer: initial ?? "", sent: "", inputing: false,
          extraImageAbsPaths: [], timer: null, closeTimer: null, finalized: false, closed: false,
          tail: Promise.resolve(),
        };
        this.streams.set(outTrackId, state);
      } catch (error) {
        this.noteCardFailure(error);
      }
    }
    if (!state) return this.bufferedStreamingHandle(userId, initial);
    const stream = state;
    const schedule = () => {
      if (stream.finalized || stream.closed || stream.timer) return;
      stream.timer = setTimeout(() => {
        stream.timer = null;
        if (!stream.finalized && !stream.closed) this.flushStream(stream);
      }, STREAM_THROTTLE_MS);
      stream.timer.unref?.();
    };
    return {
      messageId: stream.outTrackId,
      append: (delta: string) => {
        if (stream.finalized || stream.closed || !delta) return;
        stream.buffer += delta;
        schedule();
      },
      replace: (fullText: string) => {
        if (stream.finalized || stream.closed) return;
        stream.buffer = fullText;
        schedule();
      },
      addExtraImageAbsPath: (absPath: string) => {
        if (absPath && !stream.extraImageAbsPaths.includes(absPath)) stream.extraImageAbsPaths.push(absPath);
      },
      finalize: async (finalText: string) => {
        if (!this.claimStream(stream)) return;
        await this.deliverFinal({
          userId,
          text: finalText,
          terminal: "done",
          ...(stream.extraImageAbsPaths.length > 0 ? { mediaAbsPaths: [...stream.extraImageAbsPaths] } : {}),
        }, stream);
      },
      close: () => {
        if (stream.closed || stream.finalized) return;
        stream.closed = true;
        if (stream.timer) clearTimeout(stream.timer);
        stream.timer = null;
        stream.closeTimer = setTimeout(() => {
          stream.closeTimer = null;
          if (!this.claimStream(stream)) return;
          const content = cardContent(stripXdtForStreaming(stream.buffer).trim()) || stream.sent;
          void this.finishCard(stream, content).catch(() => undefined);
        }, STREAM_UNCLAIMED_CLOSE_GRACE_MS);
        stream.closeTimer.unref?.();
      },
    };
  }

  async commitFinal(output: ImFinalOutput & { progressMessageId?: string }): Promise<void> {
    const stream = output.progressMessageId ? this.streams.get(output.progressMessageId) : undefined;
    const claimed = stream && stream.userId === output.userId && this.claimStream(stream) ? stream : null;
    await this.deliverFinal(output, claimed);
  }

  private async deliverFinal(output: ImFinalOutput, stream: StreamState | null): Promise<void> {
    const api = this.requireApi();
    const target = this.resolveTarget(output.userId);
    const uploadedMedia: Array<{ mediaId: string; fallbackUrl?: string }> = [];
    let undeliveredImages = 0;

    for (const absPath of Array.from(new Set(output.mediaAbsPaths ?? []))) {
      if (uploadedMedia.length >= MAX_OUTBOUND_IMAGES) {
        undeliveredImages += 1;
        continue;
      }
      try {
        const stat = await fs.promises.stat(absPath);
        if (!stat.isFile() || stat.size > MAX_DINGTALK_IMAGE_BYTES) {
          throw new Error("dingtalk outbound image has an invalid size");
        }
        const bytes = await fs.promises.readFile(absPath);
        uploadedMedia.push({
          mediaId: await api.uploadImage(bytes, path.basename(absPath)),
        });
      } catch {
        this.log.warn("dingtalk outbound managed image upload failed");
        undeliveredImages += 1;
      }
    }

    const uploadedRemoteUrls = new Set<string>();
    const fetchRemoteImage = this.host.media?.fetchRemoteImage;
    if (fetchRemoteImage && uploadedMedia.length < MAX_OUTBOUND_IMAGES) {
      const remoteImages = collectRemoteMarkdownImages(
        output.text,
        MAX_OUTBOUND_IMAGES - uploadedMedia.length,
      );
      for (const image of remoteImages) {
        try {
          const fetched = await fetchRemoteImage(
            image.url,
            MAX_DINGTALK_IMAGE_BYTES,
          );
          uploadedMedia.push({
            mediaId: await api.uploadImage(fetched.buffer),
            fallbackUrl: image.url,
          });
          uploadedRemoteUrls.add(image.url);
        } catch {
          this.log.warn("dingtalk outbound remote image upload failed");
        }
      }
    }

    const finalText = replaceUploadedRemoteImages(
      output.text,
      uploadedRemoteUrls,
    );
    const text = finalText.trim();
    const remainder = stream && stream.api === api
      ? await this.finishStreamWithFinal(stream, text, output.terminal === "error" ? "failed" : "finished")
      : text;
    if (remainder) {
      const chunks = output.terminal === "done" && hasSupportedMarkdown(remainder)
        ? chunkMarkdownText(remainder) : null;
      if (chunks) {
        for (const chunk of chunks) await api.sendMarkdown(target, chunk);
      } else {
        await this.sendText(output.userId, remainder);
      }
    }
    const failedRemoteUrls: string[] = [];
    for (const media of uploadedMedia) {
      try {
        await api.sendUploadedImage(target, media.mediaId);
      } catch {
        this.log.warn("dingtalk outbound image send failed");
        if (media.fallbackUrl) failedRemoteUrls.push(media.fallbackUrl);
        else undeliveredImages += 1;
      }
    }
    if (failedRemoteUrls.length > 0) {
      await this.sendText(output.userId, failedRemoteUrls.join("\n"));
    }
    if (undeliveredImages > 0) {
      try {
        await this.sendText(
          output.userId,
          tt(
            "imBot.text.transport.dingtalk.imagesUndelivered",
            "⚠️ 有 {{count}} 张图片未发送（超出单次上限、图片无法读取，或上传/发送失败）。",
            { count: undeliveredImages },
          ),
        );
      } catch (error) {
        this.log.warn(`dingtalk outbound undelivered image notice failed: ${safeConnectionError(error)}`);
      }
    }
  }

  private async finishStreamWithFinal(
    stream: StreamState,
    text: string,
    status: "finished" | "failed",
  ): Promise<string | null> {
    const fitsHead = (chunk: string) => chunk.length <= AI_CARD_SPLIT_CHARS && fitsAiCard(chunk);
    const parts = splitMarkdownForCards(text, (chunk, index) =>
      index === 0 ? fitsHead(chunk) : chunk.length <= AI_CARD_SPLIT_CHARS);
    const head = parts[0] ?? "";
    const fits = fitsHead(head);
    const finished = await this.finishCard(stream, fits && head ? cardContent(head) : stream.sent, status);
    if (!finished || !fits) return text;
    return parts.slice(1).join("\n\n").trim() || null;
  }

  private async finishCard(
    stream: StreamState,
    content: string,
    status: "finished" | "failed" = "finished",
  ): Promise<boolean> {
    await stream.tail.catch(() => undefined);
    if (this.api !== stream.api) return false;
    try {
      await stream.api.streamCard(stream.outTrackId, AI_CARD_CONTENT_KEY, content, true);
    } catch (error) {
      this.log.warn(`dingtalk card stream finalize failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await stream.api.updateCard(stream.outTrackId, aiCardParams(content, status));
      return true;
    } catch (error) {
      this.log.warn(`dingtalk card finish failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private claimStream(stream: StreamState): boolean {
    if (stream.finalized) return false;
    stream.finalized = true;
    if (stream.timer) clearTimeout(stream.timer);
    if (stream.closeTimer) clearTimeout(stream.closeTimer);
    stream.timer = null;
    stream.closeTimer = null;
    this.streams.delete(stream.outTrackId);
    return true;
  }

  private flushStream(stream: StreamState): void {
    const content = cardContent(stripXdtForStreaming(stream.buffer).trim());
    if (!content || content === stream.sent) return;
    stream.sent = content;
    stream.tail = stream.tail.catch(() => undefined).then(async () => {
      if (this.api !== stream.api) return;
      try {
        if (!stream.inputing) {
          await stream.api.updateCard(stream.outTrackId, aiCardParams(content, "inputing"));
          stream.inputing = true;
        }
        await stream.api.streamCard(stream.outTrackId, AI_CARD_CONTENT_KEY, content, false);
      } catch (error) {
        this.log.warn(`dingtalk card stream update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  private bufferedStreamingHandle(userId: string, initial?: string): StreamingTextHandle {
    let buffer = initial ?? "";
    let done = false;
    const extraImageAbsPaths: string[] = [];
    return {
      messageId: `stream:${randomUUID()}`,
      append: (delta: string) => {
        if (!done) buffer += delta;
      },
      replace: (fullText: string) => {
        if (!done) buffer = fullText;
      },
      addExtraImageAbsPath: (absPath: string) => {
        if (absPath && !extraImageAbsPaths.includes(absPath)) extraImageAbsPaths.push(absPath);
      },
      finalize: async (finalText: string) => {
        if (done) return;
        done = true;
        await this.deliverFinal({
          userId,
          text: finalText || buffer,
          terminal: "done",
          ...(extraImageAbsPaths.length > 0 ? { mediaAbsPaths: [...extraImageAbsPaths] } : {}),
        }, null);
      },
      close: () => {
        done = true;
      },
    };
  }

  private findPendingCardSend(
    key: string,
  ): { messageId: string; record: CardRecord; chunks: CardSendChunk[] } | null {
    for (const [messageId, record] of this.cardRecords) {
      if (record.pendingSend?.key === key) {
        return { messageId, record, chunks: record.pendingSend.chunks };
      }
    }
    return null;
  }

  private async sendCardChunks(
    api: DingTalkApiClient,
    target: DingTalkOutboundTarget,
    chunks: CardSendChunk[],
    assertCurrent?: () => void,
    onDelivered?: () => void,
  ): Promise<void> {
    if (chunks.length === 0) return;
    const batch = chunks.slice();
    await sendTextChunks(
      batch.map((chunk) => chunk.content),
      async (_content, index) => {
        const chunk = batch[index]!;
        if (chunk.markdown) await api.sendMarkdown(target, chunk.content, assertCurrent);
        else await api.sendText(target, chunk.content, assertCurrent);
        chunks.shift();
        onDelivered?.();
      },
    );
  }

  private async sendMarkdownTo(
    api: DingTalkApiClient,
    target: DingTalkOutboundTarget,
    markdown: string,
    assertCurrent?: () => void,
  ): Promise<void> {
    await this.sendCardChunks(api, target, buildCardChunks(markdown), assertCurrent);
  }

  private async sendCompleteCommand(
    api: DingTalkApiClient,
    target: DingTalkOutboundTarget,
    { title, verbatim }: InteractiveCardSpec,
    reference: string,
    assertDelivery: () => void,
  ): Promise<void> {
    if (!verbatim) return;
    const text = [title?.trim(), verbatim.full].filter(Boolean).join("\n\n");
    if (text.length <= OUTBOUND_CHUNK_SIZE) {
      await api.sendText(target, text, assertDelivery);
    } else {
      const bytes = Buffer.from(verbatim.full, "utf8");
      const fileName = referencedCommandFilename(reference);
      const mediaId = withMediaPrefix(await api.uploadMedia("file", bytes, fileName, "text/plain"));
      await api.sendMessage(target, "sampleFile", { mediaId, fileName, fileType: "txt" }, assertDelivery);
    }
    assertDelivery();
  }

  private rememberCard(messageId: string, record: CardRecord): void {
    this.cardRecords.set(messageId, record);
    while (this.cardRecords.size > MAX_CARD_RECORDS) {
      const oldest = this.cardRecords.keys().next().value;
      if (!oldest) break;
      this.cardRecords.delete(oldest);
    }
  }

  private noteCardFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (/\bHTTP 4(?!29)\d\d\b/.test(message) || message === "dingtalk card delivery was rejected") {
      this.cardsUnavailable = true;
    }
    this.log.warn(`dingtalk card unavailable, using a Markdown fallback: ${message}`);
  }

  private mayAnswer(record: CardRecord, actorId: string): boolean {
    if (this.ownerUserId && actorId === this.ownerUserId) return true;
    return !record.deliveredToOwnerDm && record.questionRespondentId !== null && actorId === record.questionRespondentId;
  }

  private emitCardAction(record: CardRecord, messageId: string, actorId: string, index: number): void {
    const button = record.spec.buttons[index];
    if (!button) return;
    const event: IMCardActionEvent = {
      actorId,
      actorIsOwner: Boolean(this.ownerUserId && actorId === this.ownerUserId),
      channelName: this.name,
      senderId: record.lane,
      chatId: record.chatId,
      messageId,
      buttonId: button.id,
      payload: { ...(button.payload ?? {}) },
    };
    for (const handler of this.cardActionHandlers) {
      try {
        handler(event);
      } catch (error) {
        this.log.warn(`dingtalk card action handler failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async acceptCardCallback(message: DWClientDownStream, accountToken: unknown): Promise<void> {
    const callback = parseCardCallback(message.data);
    if (!callback) return;
    const record = this.cardRecords.get(callback.outTrackId);
    if (!record) {
      const api = this.api;
      if (api && callback.outTrackId.startsWith("cindy_q_") && this.ownerUserId && callback.userId === this.ownerUserId) {
        await api.updateCard(callback.outTrackId, questionCardExpired());
      }
      return;
    }
    if (record.mode !== "question" || record.closed) return;
    if (record.questionId && callback.actionIds.length > 0 && !callback.actionIds.includes(record.questionId)) return;
    if (!this.mayAnswer(record, callback.userId)) return;
    const answer = questionAnswerOf(callback.params);
    if (answer.kind !== "choice" || !/^\d{1,2}$/.test(answer.value)) return;
    const index = Number.parseInt(answer.value, 10);
    await this.runInCapturedAccountScope(accountToken, async () => {
      this.emitCardAction(record, callback.outTrackId, callback.userId, index);
    });
  }

  private tryResolveTextChoice(lane: string, senderId: string, text: string): boolean {
    const messageId = this.textChoices.get(lane);
    if (!messageId) return false;
    const record = this.cardRecords.get(messageId);
    if (!record || record.closed || record.mode !== "text") {
      this.textChoices.delete(lane);
      return false;
    }
    if (!this.mayAnswer(record, senderId)) return false;
    const index = matchTextChoice(record.spec, text);
    if (index === null) return false;
    this.textChoices.delete(lane);
    this.emitCardAction(record, messageId, senderId, index);
    return true;
  }

  private clearCardState(): void {
    for (const stream of this.streams.values()) {
      stream.finalized = true;
      if (stream.timer) clearTimeout(stream.timer);
      if (stream.closeTimer) clearTimeout(stream.closeTimer);
    }
    this.streams.clear();
    this.cardRecords.clear();
    this.textChoices.clear();
    this.cardsUnavailable = false;
  }

  async requestTextReply<T>(
    userId: string,
    prompt: string,
    parse: (text: string, isOwner?: boolean) => T | null,
    timeoutMs = INTERACTION_TIMEOUT_MS,
    shared?: { result: Promise<T>; decide(value: T): boolean },
  ): Promise<T> {
    if (this.pendingReplies.has(userId)) {
      throw new Error("DINGTALK_INTERACTION_ALREADY_PENDING");
    }
    let resolveReply!: (value: T) => void;
    let rejectReply!: (error: Error) => void;
    const reply = new Promise<T>((resolve, reject) => {
      resolveReply = resolve;
      rejectReply = reject;
    });
    const timer = setTimeout(() => {
      this.pendingReplies.delete(userId);
      rejectReply(new Error("DINGTALK_INTERACTION_TIMEOUT"));
    }, timeoutMs);
    const pending: PendingReply<T> = {
      parse,
      resolve: (value) => { if (shared) shared.decide(value); else resolveReply(value); },
      reject: rejectReply,
      timer,
    };
    this.pendingReplies.set(userId, pending as PendingReply);
    if (shared) void shared.result.then((value) => {
      if (this.pendingReplies.get(userId) === pending) this.pendingReplies.delete(userId);
      clearTimeout(timer);
      resolveReply(value);
    });
    try {
      await this.sendText(userId, prompt);
    } catch (error) {
      if (this.pendingReplies.get(userId) === pending) {
        this.pendingReplies.delete(userId);
      }
      clearTimeout(pending.timer);
      if (shared) return shared.result;
      throw error;
    }
    return reply;
  }

  private async saveAndConnect(
    credentials: Credentials,
  ): Promise<DingTalkPublicState> {
    if (!this.host.secrets.isAvailable()) {
      throw new Error("DINGTALK_SECURE_STORAGE_UNAVAILABLE");
    }

    const lease = this.options.captureOwnership?.(credentials.appKey);
    lease?.assertCurrent();
    const previous = this.readCredentials();
    const previousLease = this.client && this.connectionOwnership?.appKey === previous?.appKey
      ? this.connectionOwnership?.lease : undefined;
    const accountScope = this.host.accountScope;
    const accountToken = accountScope?.capture();
    const isSameAccount = () => !accountScope || (accountToken !== null && accountScope.isCurrent(accountToken));
    const version = this.connectionVersion + 1;
    const canRollback = () => version === this.connectionVersion && isSameAccount();
    const assertSaveCurrent = () => {
      lease?.assertCurrent();
      if (!canRollback()) throw new Error("DINGTALK_CONNECTION_REPLACED");
    };
    try {
      await this.connect(credentials, false, lease);
      assertSaveCurrent();
      if (!this.writeCredentials(credentials, assertSaveCurrent, canRollback)) {
        throw new Error("DINGTALK_CREDENTIAL_SAVE_FAILED");
      }
      if (previous?.appKey !== credentials.appKey) {
        this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET));
        this.ownerUserId = "";
      }
      return this.getPublicState();
    } catch (error) {
      if (version !== this.connectionVersion) throw error;
      if (previous && isSameAccount() && (!lease || previousLease)) {
        try {
          previousLease?.assertCurrent();
          await this.connect(previous, false, previousLease);
        } catch {
          if (version === this.connectionVersion) {
            void this.stopConnection();
            this.setStatus({ kind: "idle" });
          }
        }
      } else {
        void this.stopConnection();
        this.setStatus({ kind: "idle" });
      }
      throw error;
    }
  }

  private async clearAndDisconnect(): Promise<void> {
    const lease = this.options.captureOwnership?.(this.appKey);
    lease?.assertCurrent();
    const confirmClosed = lease?.reserveCredential?.(null);
    const version = this.connectionVersion + 1;
    await this.stopConnection();
    if (confirmClosed) {
      await this.drain.waitForPrevious();
      if (version !== this.connectionVersion) throw new Error("DINGTALK_CONNECTION_REPLACED");
      this.drain.start(true);
      confirmClosed();
    }
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(APP_KEY_SECRET));
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(APP_SECRET_SECRET));
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET));
    this.ownerUserId = "";
    this.targetByUserId.clear();
    this.seenMessageIds.clear();
    this.rejectPendingReplies("DINGTALK_CREDENTIALS_CLEARED");
    this.setStatus({ kind: "idle" });
  }

  private async connect(credentials: Credentials, retrying = false, lease = this.options.captureOwnership?.(credentials.appKey), strictStartup = false): Promise<void> {
    this.drain.assertActive();
    lease?.assertCurrent();
    const accountToken = this.host.accountScope?.capture();
    const confirmClosed = lease?.reserveCredential?.(credentials.appKey);
    const version = this.connectionVersion + (retrying ? 0 : 1);
    const assertAttemptCurrent = () => {
      this.drain.assertActive();
      if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) throw new Error("DINGTALK_CONNECTION_REPLACED");
    };
    let rejectRevocation: ((reason: unknown) => void) | undefined;
    let didRevoke = false;
    const revoke = () => {
      if (version !== this.connectionVersion || didRevoke) return;
      didRevoke = true;
      void this.stopConnection("revoke");
      this.setStatus({ kind: "idle" });
      rejectRevocation?.(lease?.signal.reason);
    };
    try {
      await this.stopConnection(retrying ? "retry" : "replace");
      assertAttemptCurrent();
      lease?.signal.addEventListener("abort", revoke, { once: true });
      this.releaseLeaseListener = () => lease?.signal.removeEventListener("abort", revoke);
      if (this.drain.strict || confirmClosed) await this.drain.waitForPrevious();
      assertAttemptCurrent();
      confirmClosed?.();
      lease?.assertCurrent();
      const revoked = lease && new Promise<never>((_resolve, reject) => { rejectRevocation = reject; });
      const opening = this.drain.track(this.openConnection(credentials, version, accountToken, lease));
      await (revoked ? Promise.race([opening, revoked]) : opening);
      lease?.assertCurrent();
      if (version !== this.connectionVersion) throw new Error("DINGTALK_CONNECTION_REPLACED");
      this.connectionRetry.reset();
    } catch (error) {
      if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) throw error;
      try { lease?.assertCurrent(); } catch (revoked) { revoke(); throw revoked; }
      const reason = safeConnectionError(error);
      this.setStatus({ kind: "error", reason });
      const saved = this.readCredentials();
      if (!strictStartup && reason !== "DINGTALK_AUTH_FAILED" && saved?.appKey === credentials.appKey
        && saved?.appSecret === credentials.appSecret) {
        this.scheduleReconnect(credentials, version, accountToken, lease);
      }
      throw error;
    } finally {
      rejectRevocation = undefined;
    }
  }

  private scheduleReconnect(credentials: Credentials, version: number, accountToken: unknown, lease?: DingTalkLease): void {
    this.connectionRetry.schedule(() => {
      if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) return;
      void this.connect(credentials, true, lease).catch(() => undefined);
    });
  }

  private async openConnection(credentials: Credentials, version: number, accountToken: unknown, lease?: DingTalkLease): Promise<void> {
    this.setStatus({ kind: "connecting" });
    const api = new DingTalkApiClient(
      credentials.appKey,
      credentials.appSecret,
      this.options.fetcher,
    );
    try {
      await api.validateCredentials();
    } catch (error) {
      api.close();
      throw createConnectionError(
        isCredentialRejection(error)
          ? "DINGTALK_AUTH_FAILED"
          : "DINGTALK_NETWORK_FAILED",
      );
    }
    if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) {
      api.close();
      throw new Error("DINGTALK_CONNECTION_REPLACED");
    }
    try { lease?.assertCurrent(); } catch (error) { api.close(); throw error; }
    const client = (this.options.clientFactory ?? createDefaultDingTalkStreamClient)(
      credentials,
    );
    this.client = client;
    this.api = api;
    this.connectionOwnership = lease ? { appKey: credentials.appKey, lease } : undefined;
    const closeAttempt = () => {
      if (this.client === client) {
        this.client = null;
        this.connectionOwnership = undefined;
      }
      if (this.api === api) this.api = null;
      this.drain.retire(client);
      api.close();
    };
    client.config.autoReconnect = false;
    client.registerCallbackListener(TOPIC_ROBOT, (message) => {
      try { lease?.assertCurrent(); } catch { return; }
      if (version !== this.connectionVersion || this.client !== client || !this.accountCurrent(accountToken)) return;
      this.ackDownstream(client, message);
      void this.drain.track(this.acceptDownstream(message, version, accountToken));
    });
    client.registerCallbackListener(TOPIC_CARD, (message) => {
      try { lease?.assertCurrent(); } catch { return; }
      if (version !== this.connectionVersion || this.client !== client || !this.accountCurrent(accountToken)) return;
      this.ackDownstream(client, message);
      void this.drain.track(this.acceptCardCallback(message, accountToken).catch((error) => {
        this.log.warn(`dingtalk card callback failed: ${error instanceof Error ? error.message : String(error)}`);
      }));
    });
    try {
      lease?.assertCurrent();
      await client.connect();
      if (this.drain.strict && client.connected && !client.registered && version === this.connectionVersion) {
        await client.waitForRegistration?.();
        if (!client.registered) throw new Error("DINGTALK_STREAM_CONNECTION_FAILED");
      }
    } catch {
      if (this.client === client || client.connected) closeAttempt();
      throw createConnectionError("DINGTALK_STREAM_CONNECTION_FAILED");
    }
    if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) {
      const late = this.client !== client && client.connected;
      if (this.client === client || late) closeAttempt();
      if (late && client.connected) client.disconnect();
      throw new Error("DINGTALK_CONNECTION_REPLACED");
    }
    try { lease?.assertCurrent(); } catch (error) {
      if (this.client === client || client.connected) closeAttempt();
      throw error;
    }
    if (!client.connected) {
      if (this.client === client) closeAttempt();
      throw createConnectionError("DINGTALK_STREAM_CONNECTION_FAILED");
    }
    this.client = client;
    this.appKey = credentials.appKey;
    this.setStatus({ kind: "connected", appId: credentials.appKey });
    this.startStatusMonitor(version, credentials, accountToken, lease);
  }

  private async stopConnection(mode: "replace" | "retry" | "revoke" = "replace"): Promise<void> {
    this.releaseLeaseListener?.();
    this.releaseLeaseListener = undefined;
    this.connectionOwnership = undefined;
    if (mode !== "retry") this.connectionRetry.reset();
    if (mode === "replace") this.connectionVersion += 1;
    this.stopStatusMonitor();
    const client = this.client;
    this.client = null;
    this.api?.close();
    this.api = null;
    if (client) this.drain.retire(client);
    if (mode !== "retry") {
      this.targetByUserId.clear();
      this.laneQueues.clear();
      this.seenMessageIds.clear();
      this.clearCardState();
      this.rejectPendingReplies("DINGTALK_CONNECTION_REPLACED");
    }
  }

  private startStatusMonitor(version: number, credentials: Credentials, accountToken: unknown, lease?: DingTalkLease): void {
    this.stopStatusMonitor();
    this.statusTimer = setInterval(() => {
      if (version !== this.connectionVersion || !this.client) return;
      try { lease?.assertCurrent(); } catch {
        void this.stopConnection();
        this.setStatus({ kind: "idle" });
        return;
      }
      if (this.client.connected) {
        if (this.status.kind !== "connected") {
          this.setStatus({ kind: "connected", appId: this.appKey });
        }
      } else {
        if (this.status.kind === "connected") this.setStatus({ kind: "connecting" });
        this.scheduleReconnect(credentials, version, accountToken, lease);
      }
    }, STATUS_POLL_MS);
  }

  private stopStatusMonitor(): void {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
  }

  private ackDownstream(
    client: DingTalkStreamClient,
    message: DWClientDownStream,
  ): void {
    try {
      client.socketCallBackResponse(message.headers.messageId, {
        success: true,
      });
    } catch (error) {
      this.log.warn(
        `dingtalk callback acknowledgement failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async acceptDownstream(
    message: DWClientDownStream,
    connectionVersion: number,
    accountToken: unknown,
  ): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(message.data);
    } catch {
      this.log.warn("dingtalk callback contained invalid JSON");
      return;
    }
    const envelope = parseInboundEnvelope(raw);
    if (!envelope || envelope.robotCode !== this.appKey) return;
    if (this.isDuplicate(envelope.messageId)) return;

    const userId =
      envelope.conversationType === "2"
        ? encodeLaneUserId(envelope.conversationId)
        : envelope.senderId;
    this.rememberTarget(userId, envelope);
    const prior = this.laneQueues.get(userId) ?? Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(() =>
        this.runInCapturedAccountScope(accountToken, () =>
          this.processEnvelope(userId, envelope, connectionVersion),
        ),
      )
      .catch((error) => {
        this.log.warn(
          `dingtalk inbound processing failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (this.laneQueues.get(userId) === next)
          this.laneQueues.delete(userId);
      });
    this.laneQueues.set(userId, next);
    await next;
  }

  private async processEnvelope(
    userId: string,
    envelope: DingTalkInboundEnvelope,
    connectionVersion: number,
  ): Promise<void> {
    if (connectionVersion !== this.connectionVersion) return;
    const isGroup = envelope.conversationType === "2";
    if (!this.ownerUserId) {
      if (isGroup || !this.claimOwner(envelope.senderId)) return;
    }
    if (!isGroup && envelope.senderId !== this.ownerUserId) return;

    const content = parseInboundContent(envelope);
    if (
      content.text &&
      (this.tryResolveTextChoice(userId, envelope.senderId, content.text) ||
        this.tryResolvePendingReply(userId, envelope.senderId, content.text))
    ) {
      return;
    }
    if (isGroup && !envelope.mentioned) return;
    const text = content.text;

    const attachments = [];
    const unsupported = [...content.unsupported];
    for (const downloadCode of content.downloadCodes) {
      const attachment = await this.resolveImage(
        downloadCode,
        connectionVersion,
      ).catch((error) => {
        this.log.warn(
          `dingtalk image download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      if (attachment) attachments.push(attachment);
      else unsupported.push({ type: "picture", label: "图片（下载失败）" });
    }
    for (const file of content.files) {
      const attachment = await this.resolveInboundFile(file, connectionVersion).catch((error) => {
        this.log.warn(
          `dingtalk file download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      if (attachment) attachments.push(attachment);
      else unsupported.push(file.video
        ? { type: "video", label: "视频（下载失败）" }
        : { type: "file", label: `文件（下载失败）：${file.fileName}` });
    }
    if (connectionVersion !== this.connectionVersion) return;

    const event: IMMessageEvent = {
      channelName: "dingtalk",
      interactionSource: {
        chatName: typeof envelope.raw.conversationTitle === 'string' ? envelope.raw.conversationTitle : envelope.conversationId,
        senderName: envelope.senderName,
      },
      senderId: userId,
      chatId: envelope.conversationId,
      contextId: this.appKey,
      messageId: envelope.messageId,
      text,
      invoked: isGroup && envelope.mentioned,
      ...(isGroup
        ? {
            speaker: {
              id: envelope.senderId,
              name: envelope.senderName,
              isOwner: envelope.senderId === this.ownerUserId,
            },
          }
        : envelope.senderId === this.ownerUserId ? { verifiedOwnerRespondentId: envelope.senderId }
        : {}),
      attachments,
      unsupported,
    };
    for (const handler of this.messageHandlers) {
      try {
        handler(event);
      } catch {
      }
    }
  }

  private async resolveImage(downloadCode: string, connectionVersion: number) {
    if (connectionVersion !== this.connectionVersion) return null;
    const media = this.host.media;
    if (!media) return null;
    const cached = await media.getCachedImage("dingtalk", downloadCode);
    if (connectionVersion !== this.connectionVersion) return null;
    if (cached) {
      return imageAttachment(cached.absPath, cached.url, cached.mimeType);
    }
    const downloaded = await this.requireApi().downloadImage(
      downloadCode,
      media.fetchRemoteImage
        ? (url, maxBytes) => media.fetchRemoteImage!(url, maxBytes)
        : undefined,
    );
    if (connectionVersion !== this.connectionVersion) return null;
    const stored = await media.cacheImage({
      integration: "dingtalk",
      token: downloadCode,
      buffer: downloaded.buffer,
      mimeType: downloaded.mimeType,
    });
    return imageAttachment(stored.absPath, stored.url, stored.mimeType ?? downloaded.mimeType);
  }

  private async resolveInboundFile(
    file: DingTalkInboundFile,
    connectionVersion: number,
  ): Promise<IMAttachment | null> {
    if (connectionVersion !== this.connectionVersion) return null;
    const files = this.host.files;
    if (!files) return null;
    const media = this.host.media;
    const bytes = await this.requireApi().downloadFile(
      file.downloadCode,
      MAX_DINGTALK_FILE_BYTES,
      media?.fetchRemoteImage
        ? (url, maxBytes) => media.fetchRemoteImage!(url, maxBytes)
        : undefined,
    );
    if (connectionVersion !== this.connectionVersion) return null;
    const staged = await files.stage({ integration: "dingtalk", buffer: bytes, fileName: file.fileName });
    if (connectionVersion !== this.connectionVersion) {
      await staged.discard().catch(() => undefined);
      return null;
    }
    const extension = path.extname(file.fileName).slice(1).toLowerCase();
    return {
      kind: "file",
      absPath: staged.absPath,
      originalName: file.fileName,
      mimeType: file.video ? `video/${/^[a-z0-9]{1,8}$/.test(extension) ? extension : "mp4"}` : "application/octet-stream",
    };
  }

  private tryResolvePendingReply(
    userId: string,
    senderId: string,
    text: string,
  ): boolean {
    if (/^\s*\[?Q[0-9a-f]{8}\]?\s+/i.test(text)) return false;
    const pending = this.pendingReplies.get(userId);
    if (!pending) return false;
    const lane = decodeLaneUserId(userId);
    if (lane && senderId !== this.ownerUserId) return true;
    const value = pending.parse(text, this.ownerUserId ? senderId === this.ownerUserId : undefined);
    if (value === null) return true;
    this.pendingReplies.delete(userId);
    clearTimeout(pending.timer);
    pending.resolve(value);
    return true;
  }

  private claimOwner(senderId: string): boolean {
    if (!this.host.secrets.isAvailable()) return false;
    this.connectionOwnership?.lease.assertCurrent();
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET), senderId)) return false;
    this.ownerUserId = senderId;
    if (this.options.ipc !== false) {
      this.host.ipc.broadcast("dingtalkBot:owner-change", {
        ownerUserId: senderId,
      });
    }
    return true;
  }

  private rememberTarget(
    userId: string,
    envelope: DingTalkInboundEnvelope,
  ): void {
    this.targetByUserId.set(userId, {
      kind: envelope.conversationType === "2" ? "group" : "direct",
      id:
        envelope.conversationType === "2"
          ? envelope.conversationId
          : envelope.senderId,
      sessionWebhook: envelope.sessionWebhook,
      sessionWebhookExpiresAt: envelope.sessionWebhookExpiresAt,
    });
  }

  private resolveTarget(userId: string): DingTalkOutboundTarget {
    const cached = this.targetByUserId.get(userId);
    if (cached) return cached;
    const lane = decodeLaneUserId(userId);
    return lane
      ? {
          kind: "group",
          id: lane.conversationId,
          sessionWebhook: null,
          sessionWebhookExpiresAt: null,
        }
      : {
          kind: "direct",
          id: userId,
          sessionWebhook: null,
          sessionWebhookExpiresAt: null,
        };
  }

  private isDuplicate(messageId: string): boolean {
    const now = Date.now();
    for (const [id, seenAt] of this.seenMessageIds) {
      if (now - seenAt > DEDUP_TTL_MS) this.seenMessageIds.delete(id);
    }
    if (this.seenMessageIds.has(messageId)) return true;
    this.seenMessageIds.set(messageId, now);
    while (this.seenMessageIds.size > DEDUP_CAPACITY) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (!oldest) break;
      this.seenMessageIds.delete(oldest);
    }
    return false;
  }

  private setStatus(status: IMStatus): void {
    this.status = status;
    if (this.options.ipc !== false) {
      this.host.ipc.broadcast("dingtalkBot:status-change", { status });
    }
    for (const handler of this.statusHandlers) {
      try {
        handler(status);
      } catch {
      }
    }
  }

  private readCredentials(): Credentials | null {
    const appKey = this.host.secrets.read(this.key(APP_KEY_SECRET))?.trim() ?? "";
    const appSecret = this.host.secrets.read(this.key(APP_SECRET_SECRET))?.trim() ?? "";
    return appKey && appSecret ? { appKey, appSecret } : null;
  }

  private writeCredentials(credentials: Credentials, assertCurrent: () => void, canRollback: () => boolean): boolean {
    const appKey = this.key(APP_KEY_SECRET);
    const secretKey = this.key(APP_SECRET_SECRET);
    const previousKey = this.host.secrets.read(appKey);
    const previousSecret = this.host.secrets.read(secretKey);
    let writingSecret = false;
    let saved = false;
    try {
      const wroteKey = this.host.secrets.write(appKey, credentials.appKey);
      assertCurrent();
      if (!wroteKey) return false;
      writingSecret = true;
      const written = this.host.secrets.write(secretKey, credentials.appSecret);
      assertCurrent();
      saved = written;
      return saved;
    } finally {
      if (!saved && canRollback()) {
        this.restoreSecret(appKey, credentials.appKey, previousKey);
        if (writingSecret && canRollback()) this.restoreSecret(secretKey, credentials.appSecret, previousSecret);
      }
    }
  }

  private restoreSecret(key: string, attempted: string, value: string | null): void {
    if (attempted === value || this.host.secrets.read(key) !== attempted) return;
    if (value === null) this.host.secrets.remove(key);
    else this.host.secrets.write(key, value);
  }

  private requireApi(): DingTalkApiClient {
    if (!this.api) throw new Error("DINGTALK_NOT_CONNECTED");
    return this.api;
  }

  private rejectPendingReplies(code: string): void {
    for (const pending of this.pendingReplies.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(code));
    }
    this.pendingReplies.clear();
  }

  private accountCurrent(token: unknown): boolean {
    const scope = this.host.accountScope;
    return !scope || (token !== null && scope.isCurrent(token));
  }

  private async runInAccountScope<T>(operation: () => Promise<T>): Promise<T> {
    const scope = this.host.accountScope;
    if (!scope) return operation();
    const token = scope.capture();
    if (token === null)
      throw new Error("[IM_NOT_READY] IM account is not active");
    return scope.run(token, operation);
  }

  private async runInCapturedAccountScope<T>(
    token: unknown,
    operation: () => Promise<T>,
  ): Promise<T> {
    const scope = this.host.accountScope;
    if (!scope) return operation();
    if (token === null || !scope.isCurrent(token)) {
      throw new Error("[IM_NOT_READY] IM account changed");
    }
    return scope.run(token, operation);
  }
}

export function createDingTalkIM(
  host: IMHost,
  options?: DingTalkIMOptions,
): DingTalkIM {
  return new DingTalkIM(host, options);
}

class ClosingDWClient extends DWClient {
  private readonly stopSignal = new AbortController();
  private attemptedSocket = false;

  override _connect(): Promise<void> {
    if (this.stopSignal.signal.aborted) return Promise.reject(new Error("DINGTALK_CONNECTION_REPLACED"));
    this.attemptedSocket = true;
    return super._connect();
  }

  override onSystem(message: DWClientDownStream) {
    super.onSystem(message);
    if (this.registered) this.emit("registered-for-handover");
  }

  async waitForRegistration() {
    if (!this.registered) await once(this, "registered-for-handover", {
      signal: AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(15_000)]),
    });
  }

  async disconnectAndWait() {
    this.stopSignal.abort();
    this.config.autoReconnect = false;
    const socket = Reflect.get(this, "socket");
    if (!socket) {
      this.disconnect();
      if (this.attemptedSocket) throw new Error("IM_TRANSPORT_CLOSE_UNCONFIRMED");
      return;
    }
    await Promise.all([socketClosed(socket), (async () => this.disconnect())()]);
  }
}

export function createDefaultDingTalkStreamClient(credentials: Credentials): DingTalkStreamClient {
  return new ClosingDWClient({
    clientId: credentials.appKey,
    clientSecret: credentials.appSecret,
    keepAlive: true,
    debug: false,
  });
}

function chunkText(text: string): string[] {
  const normalized = text.trim();
  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > OUTBOUND_CHUNK_SIZE) {
    let splitAt = remaining.lastIndexOf("\n", OUTBOUND_CHUNK_SIZE);
    if (splitAt < OUTBOUND_CHUNK_SIZE / 2) splitAt = OUTBOUND_CHUNK_SIZE;
    if (
      splitAt > 0 &&
      /[\uD800-\uDBFF]/.test(remaining[splitAt - 1] ?? "") &&
      /[\uDC00-\uDFFF]/.test(remaining[splitAt] ?? "")
    ) {
      splitAt -= 1;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, "");
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function hasSupportedMarkdown(text: string): boolean {
  return (
    /^[ \t]{0,3}(?:#{1,6}|>|[-+*]|\d+\.)[ \t]+\S/m.test(text) ||
    /(\*\*|__)(?=\S).+?\1/.test(text) ||
    /(?:^|\s)(?:\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)/.test(text) ||
    /(?<![!\\])\[[^[\]\r\n]{1,512}\]\(https?:\/\/[^\s)]{1,2048}\)/.test(text)
  );
}

function hasUnuploadedImage(text: string): boolean {
  return /!\[|<(?:[\w-]+:)?(?:img|image)\b/i.test(text);
}

function chunkMarkdownText(text: string): string[] | null {
  if (hasUnuploadedImage(text)) return null;
  const maxChunks = Math.max(2, Math.ceil(text.length / OUTBOUND_CHUNK_SIZE) * 2);
  const chunks = splitMarkdownForCards(text, (chunk, index) =>
    index < maxChunks && chunk.length <= OUTBOUND_CHUNK_SIZE);
  return chunks.length <= maxChunks && chunks.every((chunk) =>
    chunk.length <= OUTBOUND_CHUNK_SIZE && !hasUnuploadedImage(chunk)) ? chunks : null;
}

function withMediaPrefix(mediaId: string): string {
  return mediaId.startsWith("@") ? mediaId : `@${mediaId}`;
}

function withCardContext(spec: InteractiveCardSpec, note: string | null, reference: string | null): InteractiveCardSpec {
  return {
    ...spec,
    ...(note ? { body: `${note}\n\n${spec.body}` } : {}),
    ...(reference ? { title: withCommandReference(spec.title, reference) } : {}),
  };
}

function cardContent(markdown: string): string {
  const normalized = normalizeCardMarkdown(markdown.trim());
  const chars = Array.from(normalized);
  return chars.length > AI_CARD_MAX_CHARS ? `${chars.slice(0, AI_CARD_MAX_CHARS - 1).join("")}…` : normalized;
}

function fitsAiCard(markdown: string): boolean {
  return Array.from(normalizeCardMarkdown(markdown.trim())).length <= AI_CARD_MAX_CHARS;
}

const FENCE_LINE_RE = /^(\s*)(`{3,}|~{3,})([\s\S]*)$/;
const TABLE_SEP_CELL_RE = /^:?-+:?$/;

interface OpenMarkdownContext {
  fence: { marker: string; opener: string } | null;
  table: { header: string; separator: string } | null;
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = line.trim().split("|");
  if (cells[0]?.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells.length > 0 && cells.every((cell) => TABLE_SEP_CELL_RE.test(cell.trim()));
}

function isFenceClose(line: string, marker: string): boolean {
  const match = FENCE_LINE_RE.exec(line);
  if (!match) return false;
  const trimmed = marker.trimStart();
  return match[2]![0] === trimmed[0] && match[2]!.length >= trimmed.length && match[3]!.trim() === "";
}

function scanOpenMarkdownContext(text: string): OpenMarkdownContext {
  let fence: { marker: string; opener: string } | null = null;
  let table: { header: string; separator: string } | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line, fence.marker)) fence = null;
      continue;
    }
    const open = FENCE_LINE_RE.exec(line);
    if (open && !(open[2]![0] === "`" && open[3]!.includes("`"))) {
      fence = { marker: `${open[1]}${open[2]}`, opener: line };
      table = null;
      continue;
    }
    if (table) {
      if (!line.includes("|") || line.trim() === "") table = null;
      continue;
    }
    if (i > 0 && isTableSeparatorLine(line)) {
      const header = lines[i - 1]!;
      if (header.includes("|") && header.trim() !== "") {
        table = { header, separator: line };
      }
    }
  }
  return { fence, table };
}

function hasStructuredMarkdownBlock(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const open = FENCE_LINE_RE.exec(line);
    if (open && !(open[2]![0] === "`" && open[3]!.includes("`"))) return true;
    if (i > 0 && isTableSeparatorLine(line)) {
      const header = lines[i - 1]!;
      if (header.includes("|") && header.trim() !== "") return true;
    }
  }
  return false;
}

function toCardChunk(content: string): CardSendChunk {
  const trimmed = content.trim();
  return {
    markdown: hasSupportedMarkdown(trimmed) && !hasUnuploadedImage(trimmed),
    content: trimmed,
  };
}

function buildCardChunks(text: string): CardSendChunk[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (hasSupportedMarkdown(trimmed)) {
    const chunks = chunkMarkdownText(trimmed);
    if (chunks) return chunks.map((content) => ({ markdown: true, content }));
  }
  if (hasStructuredMarkdownBlock(trimmed)) {
    const maxChunks = Math.max(2, Math.ceil(trimmed.length / OUTBOUND_CHUNK_SIZE) * 2);
    const chunks = splitMarkdownForCards(trimmed, (chunk, index) =>
      index < maxChunks && chunk.length <= OUTBOUND_CHUNK_SIZE);
    if (chunks.length <= maxChunks && chunks.every((chunk) => chunk.length <= OUTBOUND_CHUNK_SIZE)) {
      return chunks.map(toCardChunk).filter((chunk) => chunk.content.length > 0);
    }
  }
  return chunkText(trimmed).map((content) => ({ markdown: false, content }));
}

function splitAiCardMarkdown(markdown: string): { head: string; tailChunks: CardSendChunk[] } {
  const trimmed = markdown.trim();
  if (!trimmed) return { head: "", tailChunks: [] };
  const fitsHead = (chunk: string) => chunk.length <= AI_CARD_SPLIT_CHARS && fitsAiCard(chunk);
  const maxChunks = Math.max(3, Math.ceil(trimmed.length / OUTBOUND_CHUNK_SIZE) * 2 + 1);
  const parts = splitMarkdownForCards(trimmed, (chunk, index) =>
    index === 0 ? fitsHead(chunk) : index < maxChunks && chunk.length <= OUTBOUND_CHUNK_SIZE);
  const head = parts[0] ?? "";
  const tailParts = parts.slice(1);
  if (!head || !fitsHead(head)) {
    return { head: "", tailChunks: buildCardChunks(trimmed) };
  }
  if (parts.length > maxChunks || tailParts.some((part) => part.length > OUTBOUND_CHUNK_SIZE)) {
    return { head, tailChunks: buildCardChunks(tailParts.join("\n\n")) };
  }
  return {
    head,
    tailChunks: tailParts.map(toCardChunk).filter((chunk) => chunk.content.length > 0),
  };
}

function sameCardSpec(a: InteractiveCardSpec, b: InteractiveCardSpec): boolean {
  return (a.title?.trim() ?? "") === (b.title?.trim() ?? "") && a.body.trim() === b.body.trim();
}

function isSpecExtension(base: InteractiveCardSpec, next: InteractiveCardSpec): boolean {
  const before = base.body.trim();
  const after = next.body.trim();
  return Boolean(before) && after.startsWith(before);
}

function continueMarkdownTail(before: string, rawTail: string): string {
  const tail = rawTail.trim();
  if (!tail) return "";
  const open = scanOpenMarkdownContext(before);
  if (open.fence) {
    const fenceTail = rawTail.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
    const lines = fenceTail.split(/\r?\n/);
    if (isFenceClose(lines[0]!, open.fence.marker)) {
      return lines.slice(1).join("\n").trim();
    }
    const reopened = `${open.fence.opener}\n${fenceTail}`;
    const trailing = scanOpenMarkdownContext(reopened).fence;
    return trailing ? `${reopened}\n${trailing.marker}` : reopened;
  }
  if (open.table) {
    if (!/^\r?\n[ \t]*\r?\n/.test(rawTail)) {
      const startsWithNewline = /^\r?\n/.test(rawTail);
      const firstLine = tail.split(/\r?\n/, 1)[0] ?? "";
      if (!startsWithNewline || firstLine.includes("|")) {
        const body = !startsWithNewline && !tail.startsWith("|") ? `|${tail}` : tail;
        return `${open.table.header}\n${open.table.separator}\n${body}`;
      }
    }
  }
  const trailing = scanOpenMarkdownContext(tail).fence;
  return trailing ? `${tail}\n${trailing.marker}` : tail;
}

function changedTail(previous: InteractiveCardSpec, next: InteractiveCardSpec): string {
  const before = previous.body.trim();
  const after = next.body.trim();
  if (before && after.startsWith(before)) {
    const tail = continueMarkdownTail(before, after.slice(before.length));
    const nextTitle = next.title?.trim() ?? "";
    if ((previous.title?.trim() ?? "") !== nextTitle && nextTitle) {
      return [`**${nextTitle}**`, tail].filter(Boolean).join("\n\n");
    }
    return tail;
  }
  return cardMarkdown(next);
}

function safeConnectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  for (const code of CONNECTION_ERROR_CODES) {
    if (message.startsWith(`[${code}]`)) return code;
  }
  return "DINGTALK_CONNECTION_ERROR";
}

function createConnectionError(code: DingTalkConnectionErrorCode): Error {
  return new Error(`[${code}] ${code}`);
}

function isCredentialRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /\bHTTP (?:400|401|403)\b/.test(message) ||
    message === "dingtalk API request returned an error" ||
    message === "dingtalk access token response is invalid"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
