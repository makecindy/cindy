import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  WSClient,
  type BaseMessage,
  type EnterChatEvent,
  type EventMessageWith,
  type FileMessage,
  type ImageMessage,
  type MixedMessage,
  type TemplateCardEventData,
  type TextMessage,
  type VideoMessage,
  type VoiceMessage,
  type WSClientOptions,
  type WsFrame,
} from "@wecom/aibot-node-sdk";

import { classifyInboundAttachment } from "../inboundKind.js";
import { socketClosed, TransportDrain, type DrainableClient } from "../createIM.js";
import { BaseIM } from "../BaseIM.js";
import { sendTextChunks } from "../sendTextChunks.js";
import type {
  ImFinalOutput,
  OutboundTurnToken,
  RichChannelIM,
} from "../channelIM.js";
import type { Logger } from "../logger.js";
import type {
  IMAttachment,
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMStatus,
  IMUnsupportedEntry,
  InteractiveCardSpec,
  SendFileResult,
  StreamingFinalizeOptions,
  StreamingTextHandle,
} from "../types.js";
import {
  collectXdtFileLinks,
  collectXdtImageUrls,
  stripXdtFileLinks,
  stripXdtForStreaming,
  stripXdtImageLinks,
} from "../xdtRefs.js";
import {
  defaultWecomHttpGetJson,
  pollWecomAppRegistration,
  requestWecomAppRegistration,
} from "./appRegistration.js";
import {
  buildWecomTemplateCard,
  parseWecomButtonKey,
} from "./cards.js";
import {
  chunkWecomMarkdown,
  decodeWecomLane,
  encodeWecomGroupLane,
  escapeWecomMarkdown,
} from "./codec.js";
import {
  MAX_MEDIA_BYTES,
  mimeTypeForFilename,
  normalizeWecomFilename,
  stageWecomDownload,
  readWecomOutboundFile,
  resolveAllowedWecomOutboundFile,
  safeWecomFilename,
} from "./media.js";
import { tt } from "../transportText.js";
import { commandReference, referencedCommandFilename } from "../verbatim.js";

const BOT_ID_SECRET_KEY = "wecom-bot-id";
const BOT_SECRET_SECRET_KEY = "wecom-bot-secret";
const OWNER_USER_ID_SECRET_KEY = "wecom-owner-user-id";
const LIFECYCLE_ANNOUNCEMENT_SECRET_KEY = "wecom-lifecycle-announcement";
const CALLBACK_TTL_MS = 4 * 60_000;
const CALLBACK_QUEUE_CAPACITY = 64;
const STREAM_SAFE_TIMEOUT_MS = 2 * 60_000 + 45_000;
const STREAM_THROTTLE_MS = 900;
const STREAM_PREVIEW_MAX_BYTES = 16 * 1024;
const STREAM_UNCLAIMED_CLOSE_GRACE_MS = 120;
const CARD_REGISTRY_CAPACITY = 512;
const CARD_UPDATE_WINDOW_MS = 4_500;
const DEDUPE_CAPACITY = 2_048;
const MAX_TERMINAL_ATTACHMENTS = 4;
const MAX_QUOTED_ATTACHMENTS = 4;
const secretWriteFailedReason = (): string =>
  tt("imBot.text.transport.wecom.secretWriteFailed", "无法使用系统安全存储保存企业微信机器人凭证");
const authFailedHint = (): string =>
  tt("imBot.text.transport.wecom.authFailedHint", "企业微信鉴权失败，请检查 Bot ID、Secret 和长连接模式");
const NO_ACCOUNT_SCOPE = Symbol("no-account-scope");

type StagedMedia = {
  attachment: IMAttachment;
  discard?: () => Promise<void>;
};

type MessageHandler = (event: IMMessageEvent) => void;
type StatusHandler = (status: IMStatus) => void;
type CardActionHandler = (event: IMCardActionEvent) => void;
type TextInterceptor = (event: IMMessageEvent) => boolean;
type WecomFrame = WsFrame<BaseMessage>;
type WecomCardEventFrame = WsFrame<EventMessageWith<TemplateCardEventData>>;
type WecomEnterChatFrame = WsFrame<EventMessageWith<EnterChatEvent>>;

interface PendingFrame {
  frame: WecomFrame;
  receivedAt: number;
}

interface PendingResponse {
  frame: WecomFrame | null;
  streamId: string;
  startedAt: number;
  passiveStarted: boolean;
}

interface ActiveStreamState {
  userId: string;
  streamId: string;
  frame: WecomFrame | null;
  startedAt: number;
  passiveStarted: boolean;
  buffer: string;
  lastSentPreview: string;
  extraImageAbsPaths: string[];
  timer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  finalized: boolean;
  closed: boolean;
  claimed: boolean;
  inFlight: Promise<void>;
  client: WSClient;
  generation: number;
}

interface CardRecord {
  taskId: string;
  lane: string;
  chatId: string;
  targetId: string;
  deliveredToOwnerDm: boolean;
  ownerDmNote?: string;
  questionRespondentId?: string;
  spec: InteractiveCardSpec;
  displayedSpec: InteractiveCardSpec;
  pendingEventFrame?: {
    frame: WecomCardEventFrame;
    receivedAt: number;
  };
}

type WecomRuntimeLease = {
  signal: AbortSignal;
  assertCurrent(): void;
  reserveCredential?(identity: string | null): () => void;
};
export interface WecomIMOptions {
  captureOwnership?(botId: string): WecomRuntimeLease;
  serializeRegistrationCommit?<T>(commit: () => Promise<T>): Promise<T>;
  clientFactory?: (options: WSClientOptions) => WSClient;
  now?: () => number;
  secretKeyPrefix?: string;
  ipc?: boolean;
  admitMember?: (chatId: string) => boolean;
  shouldAnnounceLifecycle?: () => boolean;
}

export interface WecomConfigState {
  status: IMStatus;
  botId: string | null;
  ownerUserId: string | null;
  lifecycleAnnouncement: boolean;
  saveErrorStatus?: IMStatus;
}

export function createDefaultWecomWSClient(options: WSClientOptions): WSClient {
  return new WSClient(options);
}

function createDrainableClient(factory: (options: WSClientOptions) => WSClient, options: WSClientOptions) {
  type Socket = Parameters<NonNullable<NonNullable<WSClientOptions["wsOptions"]>["finishRequest"]>>[1];
  const sockets = new Set<Socket>();
  let observed = false;
  let stopping = false;
  const client: WSClient & DrainableClient = factory({ ...options, wsOptions: { ...options.wsOptions,
    finishRequest(request, socket) {
      observed = true;
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      if (stopping) request.destroy();
      else if (options.wsOptions?.finishRequest) options.wsOptions.finishRequest(request, socket);
      else request.end();
    },
  } });
  if (client instanceof WSClient && !client.disconnectAndWait) client.disconnectAndWait = async () => {
    stopping = true;
    const proofs = Array.from(sockets, socketClosed);
    await Promise.all([...proofs, (async () => client.disconnect())()]);
    if (!observed) throw new Error("IM_TRANSPORT_CLOSE_UNCONFIRMED");
  };
  return client;
}

function nativeMediaMime(fileName: string, kind: "image" | "av", fallback: string): string {
  const classified = classifyInboundAttachment(mimeTypeForFilename(fileName), fileName);
  return classified.kind === kind ? classified.mimeType : fallback;
}

export class WecomIM extends BaseIM implements RichChannelIM {
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly cardActionHandlers = new Set<CardActionHandler>();
  private readonly textInterceptors = new Set<TextInterceptor>();
  private readonly pendingFrames = new Map<string, PendingFrame[]>();
  private readonly pendingResponses = new Map<string, PendingResponse[]>();
  private readonly activeStreams = new Map<string, ActiveStreamState>();
  private readonly outboundTurns = new Map<OutboundTurnToken, { userId: string; claimed: boolean }>();
  private readonly cardRegistry = new Map<string, CardRecord>();
  private readonly inboundTails = new Map<string, Promise<void>>();
  private readonly seenMessageIds = new Set<string>();
  private readonly now: () => number;
  private readonly drain = new TransportDrain();
  private cancelStartup?: () => void;
  private client: WSClient | null = null;
  private connectionOwnership?: { botId: string; lease: WecomRuntimeLease };
  private releaseLeaseListener?: () => void;
  private status: IMStatus = { kind: "idle" };
  private botId = "";
  private ownerUserId = "";
  private lifecycleAnnouncement = true;
  private announceNextOnline = false;
  private announcedOnline = false;
  private lastAuthFailureReason = "";
  private generation = 0;
  private registrationRunId = 0;
  private pendingRegistration?: AbortController;
  private registrationLease?: WecomRuntimeLease;
  private accountToken: unknown = NO_ACCOUNT_SCOPE;

  constructor(
    host: IMHost,
    private readonly options: WecomIMOptions = {},
  ) {
    super("wecom", host);
    this.now = options.now ?? Date.now;
  }

  initStrict() { return this.init(true); }

  async init(strict = false): Promise<void> {
    this.drain.start(strict);
    this.botId = this.host.secrets.read(this.key(BOT_ID_SECRET_KEY))?.trim() ?? "";
    this.ownerUserId =
      this.host.secrets.read(this.key(OWNER_USER_ID_SECRET_KEY))?.trim() ?? "";
    this.lifecycleAnnouncement = this.readLifecycleAnnouncementPref();
    const secret = this.host.secrets.read(this.key(BOT_SECRET_SECRET_KEY))?.trim() ?? "";
    if (!this.botId || !secret) {
      if (strict) await this.drain.waitForPrevious(this.client);
      this.setStatus({ kind: "idle" });
      return;
    }
    await this.drain.track(this.connect(this.botId, secret, { announceOnline: !strict, requireReady: strict }));
  }

  async dispose(strict = false): Promise<void> {
    if (strict) return this.drain.finish(() => {
      this.cancelRegistrationInternal();
      this.stopTransport();
    });
    this.cancelRegistrationInternal();
    await this.maybeAnnounceOffline();
    this.stopTransport();
  }

  private stopTransport() {
    this.generation += 1;
    this.announcedOnline = false;
    this.announceNextOnline = false;
    this.closeConnection();
    this.setStatus({ kind: "idle" });
  }

  private key(base: string): string {
    return `${this.options.secretKeyPrefix ?? ""}${base}`;
  }

  private readLifecycleAnnouncementPref(): boolean {
    const raw = this.host.secrets.read(this.key(LIFECYCLE_ANNOUNCEMENT_SECRET_KEY))?.trim();
    if (raw === "0" || raw === "false") return false;
    return true;
  }

  getConfigState(saveErrorStatus?: IMStatus): WecomConfigState {
    return {
      status: this.status,
      botId: this.botId || null,
      ownerUserId: this.ownerUserId || null,
      lifecycleAnnouncement: this.lifecycleAnnouncement,
      ...(saveErrorStatus ? { saveErrorStatus } : {}),
    };
  }

  getOwnerUserId(): string {
    return this.ownerUserId;
  }

  presetOwnerUserId(ownerUserId: string): boolean {
    const next = ownerUserId.trim();
    if (!next) return false;
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET_KEY), next)) return false;
    this.ownerUserId = next;
    return true;
  }

  async setConfig(payload: unknown, registrationLease?: WecomRuntimeLease): Promise<WecomConfigState> {
    this.drain.assertActive();
    const record = isRecord(payload) ? payload : {};
    const botId = typeof record.botId === "string" ? record.botId.trim() : "";
    const secret = typeof record.secret === "string" ? record.secret.trim() : "";
    if (!botId || !secret) {
      const failed: IMStatus = {
        kind: "error",
        reason: tt("imBot.text.transport.wecom.credentialsRequired", "Bot ID 和 Secret 不能为空"),
      };
      this.setStatus(failed);
      return this.getConfigState(failed);
    }
    if (!this.host.secrets.isAvailable()) {
      const failed: IMStatus = {
        kind: "error",
        reason: secretWriteFailedReason(),
      };
      this.setStatus(failed);
      return this.getConfigState(failed);
    }

    registrationLease?.assertCurrent();
    const lease = this.options.captureOwnership?.(botId);
    lease?.assertCurrent();
    const previousBotId = this.host.secrets.read(this.key(BOT_ID_SECRET_KEY));
    const previousSecret = this.host.secrets.read(this.key(BOT_SECRET_SECRET_KEY));
    const previousLease = this.client && this.connectionOwnership?.botId === previousBotId?.trim()
      ? this.connectionOwnership?.lease : undefined;
    const accountScope = this.host.accountScope;
    const accountToken = accountScope?.capture();
    const isSameAccount = () => !accountScope || (accountToken !== null && accountScope.isCurrent(accountToken));
    const attemptGeneration = this.generation + 1;
    const canRollback = () => isSameAccount() && (!lease || this.generation === attemptGeneration);
    const assertSaveCurrent = () => {
      registrationLease?.assertCurrent();
      lease?.assertCurrent();
      if (lease && !canRollback()) throw new Error("WECOM_CONNECTION_REPLACED");
    };
    const restoreConnection = async () => {
      if (!lease || this.generation !== attemptGeneration) return;
      this.closeConnection();
      try {
        if (isSameAccount() && previousLease && previousBotId?.trim() && previousSecret?.trim()) {
          await this.connect(previousBotId.trim(), previousSecret.trim(), { announceOnline: false }, previousLease);
          return;
        }
      } catch (error) {
        this.log.warn("previous WeCom connection could not be restored", safeError(error));
      }
      this.setStatus({ kind: "idle" });
    };
    const botChanged = Boolean(
      previousBotId?.trim() && previousBotId.trim() !== botId,
    );
    const botIdKey = this.key(BOT_ID_SECRET_KEY);
    const botSecretKey = this.key(BOT_SECRET_SECRET_KEY);
    let writingCredentials = false;
    let writingSecret = false;
    let saved = false;
    try {
      if (lease) {
        const opened = await this.drain.track(this.openForSave(botId, secret, lease, registrationLease?.signal));
        assertSaveCurrent();
        if (this.client !== opened) throw new Error("WECOM_CONNECTION_REPLACED");
      }
      writingCredentials = true;
      const wroteBotId = this.host.secrets.write(botIdKey, botId);
      assertSaveCurrent();
      if (wroteBotId) {
        writingSecret = true;
        const wroteSecret = this.host.secrets.write(botSecretKey, secret);
        assertSaveCurrent();
        saved = wroteSecret;
      }
    } finally {
      if (!saved) {
        try {
          if (writingCredentials && canRollback()) this.restoreSecret(botIdKey, botId, previousBotId);
          if (writingSecret && canRollback()) this.restoreSecret(botSecretKey, secret, previousSecret);
        } finally {
          await restoreConnection();
        }
      }
    }
    if (!saved) {
      const failed: IMStatus = {
        kind: "error",
        reason: secretWriteFailedReason(),
      };
      if (!this.client || !lease) this.setStatus(failed);
      return this.getConfigState(failed);
    }
    if (botChanged) {
      this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET_KEY));
      this.ownerUserId = "";
    }
    this.botId = botId;
    if (!lease) await this.connect(botId, secret, { announceOnline: false });
    return this.getConfigState();
  }

  async clearCredentials(): Promise<WecomConfigState> {
    const lease = this.options.captureOwnership?.(this.botId);
    lease?.assertCurrent();
    this.cancelRegistrationInternal();
    this.generation += 1;
    this.announcedOnline = false;
    this.announceNextOnline = false;
    this.closeConnection();
    const confirmClosed = lease?.reserveCredential?.(null);
    if (confirmClosed) {
      const generation = this.generation;
      await this.drain.waitForPrevious();
      if (generation !== this.generation) throw new Error("WECOM_CONNECTION_REPLACED");
      this.drain.start(true);
      confirmClosed();
    }
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(BOT_ID_SECRET_KEY));
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(BOT_SECRET_SECRET_KEY));
    lease?.assertCurrent();
    this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET_KEY));
    this.botId = "";
    this.ownerUserId = "";
    this.setStatus({ kind: "idle" });
    return this.getConfigState();
  }

  registerIpc(): void {
    if (this.options.ipc === false) return;
    const runAccountScoped = <T>(operation: () => Promise<T>): Promise<T> => {
      const accountScope = this.host.accountScope;
      if (!accountScope) return operation();
      const token = accountScope.capture();
      if (token === null) {
        return Promise.reject(
          new Error("[IM_NOT_READY] IM account is not active"),
        );
      }
      return accountScope.run(token, operation);
    };

    this.host.ipc.handle("wecomBot:get-status", () => this.getConfigState());
    this.host.ipc.handle("wecomBot:set-config", (payload) =>
      runAccountScoped(() => this.setConfig(payload)),
    );
    this.host.ipc.handle("wecomBot:reconnect", () =>
      runAccountScoped(async () => {
        const botId = this.host.secrets.read(this.key(BOT_ID_SECRET_KEY))?.trim() ?? "";
        const secret =
          this.host.secrets.read(this.key(BOT_SECRET_SECRET_KEY))?.trim() ?? "";
        if (botId && secret) await this.connect(botId, secret, { announceOnline: false });
        return this.getConfigState();
      }),
    );
    this.host.ipc.handle("wecomBot:disconnect", () =>
      runAccountScoped(() => this.clearCredentials()),
    );
    this.host.ipc.handle("wecomBot:set-lifecycle-announcement", (payload) =>
      runAccountScoped(async () => {
        const record = isRecord(payload) ? payload : {};
        this.options.captureOwnership?.(this.botId)?.assertCurrent();
        const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
        if (
          !this.host.secrets.write(
            this.key(LIFECYCLE_ANNOUNCEMENT_SECRET_KEY),
            enabled ? "1" : "0",
          )
        ) {
          throw new Error("WeCom lifecycle preference could not be saved");
        }
        this.lifecycleAnnouncement = enabled;
        this.broadcastStatus();
        return { ok: true, lifecycleAnnouncement: enabled };
      }),
    );
    this.host.ipc.handle("wecomBot:registration-begin", () =>
      this.drain.track(this.beginAppRegistration()),
    );
    this.host.ipc.handle("wecomBot:registration-cancel", (payload) => {
      const record = isRecord(payload) ? payload : {};
      const requestedRunId =
        typeof record.runId === "number" ? record.runId : undefined;
      this.cancelAppRegistration(requestedRunId);
      return { ok: true };
    });
  }

  private cancelRegistrationInternal(): void {
    this.registrationRunId += 1;
    this.pendingRegistration?.abort();
    this.pendingRegistration = undefined;
  }

  private cancelAppRegistration(requestedRunId?: number): void {
    if (!this.leaseCurrent(this.registrationLease)) return;
    const currentRunId = this.registrationRunId;
    if (requestedRunId !== undefined && requestedRunId !== currentRunId) return;
    this.cancelRegistrationInternal();
    if (this.options.ipc !== false) {
      this.host.ipc.broadcast("wecomBot:registration-status", {
        status: "cancelled",
        runId: currentRunId,
      });
    }
  }

  private async beginAppRegistration(): Promise<{
    ok: boolean;
    scode?: string;
    verificationUrl?: string;
    qrPageUrl?: string;
    expiresIn?: number;
    runId?: number;
    error?: string;
  }> {
    this.drain.assertActive();
    const lease = this.options.captureOwnership?.(this.botId);
    lease?.assertCurrent();
    this.cancelRegistrationInternal();
    const runId = this.registrationRunId;
    const pending = new AbortController();
    this.pendingRegistration = pending;
    this.registrationLease = lease;
    const accountScope = this.host.accountScope;
    const token = accountScope ? accountScope.capture() : NO_ACCOUNT_SCOPE;
    const isScopeCurrent = () =>
      (!accountScope || (token !== null && accountScope.isCurrent(token))) && this.leaseCurrent(lease);
    if (!isScopeCurrent()) {
      return { ok: false, error: "[IM_NOT_READY] IM account is not active" };
    }

    const httpGetJson = this.host.httpGetJson ?? defaultWecomHttpGetJson;
    try {
      const begin = await requestWecomAppRegistration(httpGetJson);
      if (runId !== this.registrationRunId || !isScopeCurrent()) {
        return { ok: false, error: "CANCELLED" };
      }
      void this.drain.track(this.pollRegistrationInBackground(
        runId,
        begin.scode,
        begin.interval,
        begin.expiresIn,
        token,
        pending,
        lease,
      ));
      return {
        ok: true,
        scode: begin.scode,
        verificationUrl: begin.verificationUrl,
        qrPageUrl: begin.qrPageUrl,
        expiresIn: begin.expiresIn,
        runId,
      };
    } catch (error) {
      const message = sanitizeReason(
        error instanceof Error ? error.message : String(error),
      );
      this.log.warn("wecom registration begin failed", safeError(error));
      return { ok: false, error: message };
    }
  }

  private async pollRegistrationInBackground(
    runId: number,
    scode: string,
    intervalSeconds: number,
    expiresInSeconds: number,
    accountToken: unknown,
    pending: AbortController,
    lease?: WecomRuntimeLease,
  ): Promise<void> {
    const accountScope = this.host.accountScope;
    const isCurrent = () =>
      runId === this.registrationRunId && this.leaseCurrent(lease) &&
      (!accountScope ||
        (accountToken !== NO_ACCOUNT_SCOPE &&
          accountToken !== null &&
          accountScope.isCurrent(accountToken)));
    const broadcast = (payload: Record<string, unknown>) => {
      if (this.options.ipc !== false) {
        this.host.ipc.broadcast("wecomBot:registration-status", {
          ...payload,
          runId,
        });
      }
    };
    const httpGetJson = this.host.httpGetJson ?? defaultWecomHttpGetJson;
    const deadline = this.now() + expiresInSeconds * 1_000;
    const intervalMs = Math.max(intervalSeconds, 1) * 1_000;
    const pollSignal = lease ? AbortSignal.any([pending.signal, lease.signal]) : pending.signal;

    while (this.now() < deadline && isCurrent()) {
      await delay(intervalMs, pollSignal);
      if (!isCurrent()) return;

      let poll;
      try {
        poll = await pollWecomAppRegistration(httpGetJson, scode);
      } catch (error) {
        if (!isCurrent()) return;
        broadcast({
          status: "error",
          error: sanitizeReason(
            error instanceof Error ? error.message : String(error),
          ),
        });
        return;
      }
      if (!isCurrent()) return;

      if (poll.status === "pending") {
        broadcast({ status: "pending" });
        continue;
      }
      if (poll.status === "scanned") {
        broadcast({ status: "scanned" });
        continue;
      }
      if (poll.status === "success") {
        try {
          const registration = {
            signal: pollSignal,
            assertCurrent() {
              if (!isCurrent()) throw new Error("WECOM_REGISTRATION_CANCELLED");
            },
          };
          const apply = () =>
            this.setConfig({
              botId: poll.result.botId,
              secret: poll.result.secret,
            }, registration);
          const commit = () => {
            if (!isCurrent()) throw new Error("WECOM_REGISTRATION_CANCELLED");
            return accountScope ? accountScope.run(accountToken, apply) : apply();
          };
          const serialize = this.options.serializeRegistrationCommit;
          const state = serialize ? await serialize(commit) : await commit();
          if (!isCurrent()) return;
          if (state.saveErrorStatus?.kind === "error") {
            broadcast({
              status: "error",
              error: state.saveErrorStatus.reason,
            });
            return;
          }
          broadcast({ status: "success" });
        } catch (error) {
          if (!isCurrent()) return;
          broadcast({
            status: "error",
            error: sanitizeReason(
              error instanceof Error ? error.message : String(error),
            ),
          });
        }
        return;
      }
      if (poll.status === "expired") {
        broadcast({ status: "expired", error: poll.message });
        return;
      }
      broadcast({ status: "error", error: poll.message });
      return;
    }

    if (isCurrent()) {
      broadcast({ status: "expired" });
    }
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

  onTextMessageIntercept(handler: TextInterceptor): () => void {
    this.textInterceptors.add(handler);
    return () => this.textInterceptors.delete(handler);
  }

  getStatus(): IMStatus {
    return this.status;
  }

  beginOutboundTurn(userId: string): OutboundTurnToken {
    const token = `turn:${randomUUID()}`;
    this.outboundTurns.set(token, { userId, claimed: false });
    return token;
  }

  endOutboundTurn(token: OutboundTurnToken): void {
    this.outboundTurns.delete(token);
  }

  async sendText(
    userId: string,
    text: string,
    opts?: NonNullable<Parameters<RichChannelIM["sendText"]>[2]> & { assertCurrent?: () => void },
  ): Promise<{ messageId: string }> {
    const chunks = chunkWecomMarkdown(escapeWecomMarkdown(text));
    return this.sendChunks(userId, chunks, "newest", opts?.assertCurrent);
  }

  async sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: Parameters<WecomIM["sendText"]>[2],
  ): Promise<{ messageId: string }> {
    return this.sendChunks(userId, chunkWecomMarkdown(markdown), "newest", opts?.assertCurrent);
  }

  routesOwnerDmCard(userId: string): boolean {
    return Boolean(this.ownerUserId && decodeWecomLane(userId).kind === "group");
  }

  async sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: Parameters<RichChannelIM["sendInteractiveCard"]>[2],
  ): Promise<{ messageId: string }> {
    const client = this.requireConnectedClient();
    const generation = this.generation;
    const lane = decodeWecomLane(userId);
    const deliverToOwnerDm = Boolean(
      opts?.deliverToOwnerDm && lane.kind === "group" && this.ownerUserId,
    );
    const targetId = deliverToOwnerDm ? this.ownerUserId : lane.targetId;
    const ownerDmNote = deliverToOwnerDm ? opts?.ownerDmNote : undefined;
    const taskId = `cindy_${randomUUID().replace(/-/g, "")}`;
    const built = buildWecomTemplateCard(withOwnerDmNote(spec, ownerDmNote), taskId);

    if (built.longBodyMarkdown) {
      await this.sendCardMarkdown(client, targetId, built.longBodyMarkdown);
    }
    if (built.verbatimFileText !== undefined) {
      await this.sendCardFile(client, generation, targetId, built.verbatimFileText, referencedCommandFilename(commandReference(taskId)));
    }

    if (!this.isCurrent(client, generation)) throw new Error("WECOM_NOT_CONNECTED");
    await client.sendMessage(targetId, {
      msgtype: "template_card",
      template_card: built.card,
    });

    if (!this.isCurrent(client, generation)) throw new Error("WECOM_NOT_CONNECTED");
    this.rememberCard({
      taskId,
      lane: userId,
      chatId: lane.targetId,
      targetId,
      deliveredToOwnerDm: deliverToOwnerDm,
      ...(ownerDmNote ? { ownerDmNote } : {}),
      ...(opts?.questionRespondentId
        ? { questionRespondentId: opts.questionRespondentId }
        : {}),
      spec,
      displayedSpec: spec,
    });
    return { messageId: taskId };
  }

  async patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    await this.updateInteractiveCard(messageId, { body: markdown, buttons: [] });
  }

  async updateInteractiveCard(
    messageId: string,
    spec: InteractiveCardSpec,
    opts?: { questionRespondentId?: string; questionClosed?: boolean },
  ): Promise<void> {
    const record = this.cardRegistry.get(messageId);
    if (!record) return;
    const verbatim = spec.verbatim ?? record.spec.verbatim;
    record.spec = spec;
    if (opts?.questionRespondentId !== undefined) {
      record.questionRespondentId = opts.questionRespondentId;
    }
    const visibleSpec = withOwnerDmNote(verbatim ? { ...spec, verbatim } : spec, record.ownerDmNote);
    const built = buildWecomTemplateCard(visibleSpec, messageId);
    const client = this.client;
    if (!client || !client.isConnected) return;

    const generation = this.generation;
    const pendingEvent = record.pendingEventFrame;
    record.pendingEventFrame = undefined;
    let updated = false;
    if (
      pendingEvent &&
      this.now() - pendingEvent.receivedAt < CARD_UPDATE_WINDOW_MS &&
      typeof client.updateTemplateCard === "function"
    ) {
      try {
        await client.updateTemplateCard(pendingEvent.frame, built.card);
        record.displayedSpec = spec;
        updated = true;
      } catch (error) {
        this.log.warn(
          "in-place template card update failed; falling back to status notice",
          safeError(error),
        );
      }
    }

    if (record.spec !== spec || !this.isCurrent(client, generation)) return;
    const markdown = updated ? built.longBodyMarkdown : visibleSpec.body.trim() || visibleSpec.title;
    if (markdown) await this.sendCardMarkdown(client, record.targetId, markdown);
  }

  private async sendCardMarkdown(client: WSClient, targetId: string, markdown: string): Promise<void> {
    const generation = this.generation;
    for (const chunk of chunkWecomMarkdown(markdown)) {
      if (!this.isCurrent(client, generation)) return;
      await client.sendMessage(targetId, {
        msgtype: "markdown",
        markdown: { content: chunk },
      });
    }
  }

  private async sendCardFile(client: WSClient, generation: number, targetId: string, text: string, filename: string): Promise<void> {
    if (!this.isCurrent(client, generation)) throw new Error("WECOM_NOT_CONNECTED");
    const uploaded = await client.uploadMedia(Buffer.from(text, "utf8"), {
      type: "file",
      filename,
    });
    if (!this.isCurrent(client, generation)) throw new Error("WECOM_NOT_CONNECTED");
    await client.sendMediaMessage(targetId, "file", uploaded.media_id);
  }

  async startStreamingText(
    userId: string,
    initial?: string,
    opts?: { threadTs?: string; turn?: OutboundTurnToken; activeOnly?: boolean },
  ): Promise<StreamingTextHandle> {
    const client = this.requireConnectedClient();
    const generation = this.generation;
    const turn = opts?.turn === undefined ? undefined : this.outboundTurns.get(opts.turn);
    const claimFrame = turn
      ? turn.userId === userId && !turn.claimed
      : opts?.turn === undefined && ![...this.outboundTurns.values()].some(
          (activeTurn) => activeTurn.userId === userId,
        );
    if (turn && claimFrame) turn.claimed = true;
    const frame = claimFrame && !opts?.activeOnly ? this.claimOldestFrame(userId) : null;
    const streamId = randomUUID();
    const initialText = initial?.trim()
      ? stripXdtForStreaming(initial.trim())
      : tt("imBot.text.transport.wecom.thinking", "思考中…");

    const state: ActiveStreamState = {
      userId,
      streamId,
      frame,
      startedAt: this.now(),
      passiveStarted: false,
      buffer: initial ?? "",
      lastSentPreview: "",
      extraImageAbsPaths: [],
      timer: null,
      closeTimer: null,
      finalized: false,
      closed: false,
      claimed: false,
      inFlight: Promise.resolve(),
      client,
      generation,
    };
    this.activeStreams.set(streamId, state);

    if (frame) {
      try {
        const preview = clampStreamPreview(initialText);
        await client.replyStream(frame, streamId, preview, false);
        state.passiveStarted = true;
        state.lastSentPreview = preview;
      } catch (error) {
        this.log.warn(
          "failed to start passive stream; will deliver via active send",
          safeError(error),
        );
      }
    }

    const flushPreview = () => {
      state.timer = null;
      if (
        state.finalized ||
        state.closed ||
        state.claimed ||
        !state.frame ||
        !state.passiveStarted ||
        !this.isCurrent(state.client, state.generation)
      ) {
        return;
      }
      if (this.now() - state.startedAt >= STREAM_SAFE_TIMEOUT_MS) return;
      const preview = clampStreamPreview(
        stripXdtForStreaming(state.buffer).trim() || initialText,
      );
      if (!preview || preview === state.lastSentPreview) return;
      state.lastSentPreview = preview;
      state.inFlight = state.inFlight
        .catch(() => undefined)
        .then(async () => {
          if (
            state.finalized ||
            state.closed ||
            state.claimed ||
            !state.frame ||
            !this.isCurrent(state.client, state.generation)
          ) {
            return;
          }
          try {
            if (typeof state.client.replyStreamNonBlocking === "function") {
              await state.client.replyStreamNonBlocking(
                state.frame,
                state.streamId,
                preview,
                false,
              );
            } else {
              await state.client.replyStream(
                state.frame,
                state.streamId,
                preview,
                false,
              );
            }
          } catch (error) {
            this.log.warn("intermediate stream patch failed", safeError(error));
          }
        });
    };

    const scheduleFlush = () => {
      if (state.finalized || state.closed || state.claimed || state.timer) return;
      if (!state.frame || !state.passiveStarted) return;
      state.timer = setTimeout(flushPreview, STREAM_THROTTLE_MS);
      state.timer.unref?.();
    };

    return {
      messageId: streamId,
      append: (delta: string) => {
        if (state.finalized || state.closed || !delta) return;
        state.buffer += delta;
        scheduleFlush();
      },
      replace: (fullText: string) => {
        if (state.finalized || state.closed) return;
        state.buffer = fullText;
        scheduleFlush();
      },
      addExtraImageAbsPath: (absPath: string) => {
        if (!absPath || state.extraImageAbsPaths.includes(absPath)) return;
        state.extraImageAbsPaths.push(absPath);
      },
      finalize: async (finalText: string, _options?: StreamingFinalizeOptions) => {
        if (state.finalized) return;
        state.finalized = true;
        state.claimed = true;
        this.clearStreamTimers(state);
        this.activeStreams.delete(streamId);
        await state.inFlight.catch(() => undefined);
        const deliveryCurrent = opts?.activeOnly ? () => this.isCurrent(client, generation) : undefined;
        if (deliveryCurrent && !deliveryCurrent()) return;
        await this.deliverTerminalPayload(
          {
            userId,
            text: finalText,
            terminal: "done",
            ...(state.extraImageAbsPaths.length > 0
              ? { mediaAbsPaths: [...state.extraImageAbsPaths] }
              : {}),
          },
          {
            frame: state.frame,
            streamId: state.streamId,
            startedAt: state.startedAt,
            passiveStarted: state.passiveStarted,
          },
          deliveryCurrent,
        );
      },
      close: () => {
        if (state.closed || state.finalized) return;
        state.closed = true;
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        if (state.frame && state.passiveStarted) {
          state.closeTimer = setTimeout(() => {
            state.closeTimer = null;
            if (state.claimed || state.finalized) return;
            this.activeStreams.delete(streamId);
            if (
              !this.isCurrent(state.client, state.generation) ||
              this.now() - state.startedAt >= STREAM_SAFE_TIMEOUT_MS
            ) {
              return;
            }
            const closingText = state.lastSentPreview.trim() || " ";
            void state.client
              .replyStream(state.frame!, state.streamId, closingText, true)
              .catch(() => undefined);
          }, STREAM_UNCLAIMED_CLOSE_GRACE_MS);
          state.closeTimer.unref?.();
        } else {
          this.activeStreams.delete(streamId);
        }
      },
    };
  }

  async sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: { threadTs?: string; usePendingFrame?: boolean; deliveryCurrent?: () => boolean },
  ): Promise<SendFileResult> {
    let uploaded = false;
    try {
      const client = this.requireConnectedClient();
      const generation = this.generation;
      const deliveryCurrent = () =>
        this.isCurrent(client, generation) && client.isConnected && (opts?.deliveryCurrent?.() ?? true);
      const local = await readWecomOutboundFile(absPath, displayName);
      if (!deliveryCurrent()) return { ok: false, reason: "SEND_FAIL" };
      const result = await client.uploadMedia(local.buffer, {
        type: local.mediaType,
        filename: local.filename,
      });
      uploaded = true;
      if (!deliveryCurrent()) return { ok: false, reason: "SEND_FAIL" };
      const lane = decodeWecomLane(userId);
      const frame =
        opts?.usePendingFrame === false ? null : this.claimNewestFrame(userId);
      if (frame) {
        try {
          await client.replyMedia(frame, local.mediaType, result.media_id);
          return { ok: true, messageId: randomUUID() };
        } catch (error) {
          this.log.warn(
            "passive media reply failed; using active send",
            safeError(error),
          );
        }
      }
      if (frame && !deliveryCurrent()) return { ok: false, reason: "SEND_FAIL" };
      await client.sendMediaMessage(
        lane.targetId,
        local.mediaType,
        result.media_id,
      );
      return { ok: true, messageId: randomUUID() };
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "WECOM_FILE_NOT_FOUND") {
        return { ok: false, reason: "NOT_FOUND" };
      }
      if (code === "WECOM_FILE_EMPTY") return { ok: false, reason: "EMPTY" };
      if (code === "WECOM_FILE_TOO_LARGE")
        return { ok: false, reason: "TOO_LARGE" };
      if (error instanceof Error && error.message === "WECOM_NOT_CONNECTED") {
        return { ok: false, reason: "SEND_FAIL" };
      }
      this.log.warn("failed to send media", safeError(error));
      return { ok: false, reason: uploaded ? "SEND_FAIL" : "UPLOAD_FAIL" };
    }
  }

  async beginReply(userId: string): Promise<void> {
    const client = this.requireConnectedClient();
    const response: PendingResponse = {
      frame: this.claimOldestFrame(userId),
      streamId: randomUUID(),
      startedAt: this.now(),
      passiveStarted: false,
    };
    this.enqueueResponse(userId, response);
    if (!response.frame) return;
    try {
      await client.replyStream(response.frame, response.streamId, " ", false);
      response.passiveStarted = true;
    } catch (error) {
      this.log.warn(
        "failed to start passive stream; final reply will use active send",
        safeError(error),
      );
    }
  }

  async commitFinal(
    output: ImFinalOutput & { progressMessageId?: string },
  ): Promise<void> {
    let response: PendingResponse | null = null;
    if (output.progressMessageId) {
      const active = this.activeStreams.get(output.progressMessageId);
      if (active && active.userId === output.userId && !active.finalized) {
        active.claimed = true;
        active.finalized = true;
        this.clearStreamTimers(active);
        this.activeStreams.delete(output.progressMessageId);
        await active.inFlight.catch(() => undefined);
        response = {
          frame: active.frame,
          streamId: active.streamId,
          startedAt: active.startedAt,
          passiveStarted: active.passiveStarted,
        };
      }
    }
    if (!response) {
      response = this.claimOldestResponse(output.userId);
    }
    await this.deliverTerminalPayload(output, response);
  }

  private async deliverTerminalPayload(
    output: ImFinalOutput,
    response: PendingResponse | null,
    deliveryCurrent?: () => boolean,
  ): Promise<void> {
    const fileLinks = collectXdtFileLinks(output.text);
    const imageUrls = collectXdtImageUrls(output.text);
    const attachments: Array<{ absPath: string; displayName?: string }> = [];
    const seenPaths = new Set<string>();
    const addAttachment = (absPath: string, displayName?: string) => {
      if (seenPaths.has(absPath)) return;
      seenPaths.add(absPath);
      attachments.push({
        absPath,
        ...(displayName ? { displayName } : {}),
      });
    };
    let rejectedFileCount = 0;
    let unresolvedImageCount = 0;
    for (const link of fileLinks) {
      const resolved = await resolveAllowedWecomOutboundFile(
        link.absPath,
        output.allowedFileRoots ?? [],
      );
      if (!resolved) {
        rejectedFileCount += 1;
        this.log.warn("skipped terminal file attachment outside allowed roots");
        continue;
      }
      addAttachment(resolved, link.alt || undefined);
    }
    for (const url of imageUrls) {
      const absPath = this.host.media?.resolveMediaUrl(url) ?? null;
      if (absPath) {
        addAttachment(absPath);
      } else {
        unresolvedImageCount += 1;
        this.log.warn("failed to resolve terminal managed image", { url });
      }
    }
    for (const absPath of output.mediaAbsPaths ?? []) addAttachment(absPath);

    const omittedAttachmentCount = Math.max(
      0,
      attachments.length - MAX_TERMINAL_ATTACHMENTS,
    );
    const attachmentNotice = omittedAttachmentCount
      ? tt(
          "imBot.text.transport.wecom.attachmentsOmitted",
          "⚠️ 另有 {{count}} 个附件未发送（企业微信单次最多发送 {{max}} 个）。",
          { count: omittedAttachmentCount, max: MAX_TERMINAL_ATTACHMENTS },
        )
      : "";
    const rejectedFileNotice = rejectedFileCount
      ? tt(
          "imBot.text.transport.wecom.filesRejected",
          "⚠️ 有 {{count}} 个文件附件未发送（不在当前工作目录内或无法验证）。",
          { count: rejectedFileCount },
        )
      : "";
    const unresolvedImageNotice = unresolvedImageCount
      ? tt(
          "imBot.text.transport.wecom.imagesUnresolved",
          "⚠️ 有 {{count}} 张图片未发送（图片已不存在或无法读取）。",
          { count: unresolvedImageCount },
        )
      : "";
    const visibleText = [
      stripXdtFileLinks(stripXdtImageLinks(output.text)).trim(),
      attachmentNotice,
      rejectedFileNotice,
      unresolvedImageNotice,
    ]
      .filter(Boolean)
      .join("\n\n");
    const chunks = chunkWecomMarkdown(
      visibleText ||
        (attachments.length > 0
          ? tt("imBot.text.transport.wecom.attachmentsBelow", "📎 附件如下")
          : ""),
    );
    if (deliveryCurrent && !deliveryCurrent()) return;
    await this.sendFinalChunks(output.userId, chunks, response, deliveryCurrent);
    let failedAttachmentCount = 0;
    for (const attachment of attachments.slice(0, MAX_TERMINAL_ATTACHMENTS)) {
      if (deliveryCurrent && !deliveryCurrent()) return;
      const result = await this.sendFile(
        output.userId,
        attachment.absPath,
        attachment.displayName,
        { usePendingFrame: false, deliveryCurrent },
      );
      if (!result.ok) {
        failedAttachmentCount += 1;
        this.log.warn("failed to send terminal attachment", {
          reason: result.reason,
        });
      }
    }
    if (failedAttachmentCount > 0 && (!deliveryCurrent || deliveryCurrent())) {
      try {
        await this.sendChunks(
          output.userId,
          chunkWecomMarkdown(
            tt(
              "imBot.text.transport.wecom.attachmentsFailed",
              "⚠️ 有 {{count}} 个附件发送失败，请稍后重试。",
              { count: failedAttachmentCount },
            ),
          ),
          "none",
        );
      } catch (error) {
        this.log.warn(
          "failed to report terminal attachment delivery failure",
          safeError(error),
        );
      }
    }
  }

  private openForSave(botId: string, secret: string, lease: WecomRuntimeLease, cancellation?: AbortSignal): Promise<WSClient> {
    const signal = cancellation ? AbortSignal.any([lease.signal, cancellation]) : lease.signal;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let client: WSClient | undefined;
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        if (this.cancelStartup === revoked) this.cancelStartup = undefined;
        signal.removeEventListener("abort", revoked);
        client?.off("connected", connected);
        client?.off("error", failed);
        if (error || !client) reject(error ?? new Error("WECOM_CONNECTION_REPLACED"));
        else resolve(client);
      };
      const connected = () => finish();
      const failed = () => finish(new Error("WECOM_CONNECTION_FAILED"));
      const revoked = () => finish(new Error("WECOM_OWNERSHIP_CHANGED"));
      const timeout = setTimeout(failed, 15_000);
      timeout.unref();
      signal.addEventListener("abort", revoked, { once: true });
      try {
        void this.connect(botId, secret, { announceOnline: false }, lease, candidate => {
          client = candidate;
          this.cancelStartup = revoked;
          candidate.once("connected", connected);
          candidate.once("error", failed);
        }).catch(failed);
      } catch { failed(); }
    });
  }

  private closeConnection(): void {
    this.cancelStartup?.();
    this.cancelStartup = undefined;
    this.releaseLeaseListener?.();
    this.releaseLeaseListener = undefined;
    this.connectionOwnership = undefined;
    const client = this.client;
    this.client = null;
    if (client) this.drain.retire(client);
    this.clearTransientRuntimeState();
  }

  private async connect(
    botId: string,
    secret: string,
    opts?: { announceOnline?: boolean; requireReady?: boolean },
    lease = this.options.captureOwnership?.(botId),
    beforeConnect?: (client: WSClient) => void,
  ): Promise<void> {
    this.drain.assertActive();
    lease?.assertCurrent();
    const confirmClosed = lease?.reserveCredential?.(botId);
    const generation = (this.generation += 1);
    this.accountToken = this.host.accountScope
      ? this.host.accountScope.capture()
      : NO_ACCOUNT_SCOPE;
    this.closeConnection();
    if (this.drain.strict || confirmClosed) {
      await this.drain.waitForPrevious();
      this.drain.assertActive();
      if (this.generation !== generation || !this.accountCurrent()) throw new Error("WECOM_CONNECTION_REPLACED");
      lease?.assertCurrent();
      confirmClosed?.();
    }
    this.lastAuthFailureReason = "";
    this.announceNextOnline = opts?.announceOnline === true;
    this.announcedOnline = false;
    this.setStatus({ kind: "connecting" });

    const clientFactory = this.options.clientFactory ?? createDefaultWecomWSClient;
    const client = createDrainableClient(clientFactory, {
      botId,
      secret,
      ...(lease ? { wsOptions: { finishRequest(request: import("node:http").ClientRequest) {
        try { lease.assertCurrent(); } catch { request.destroy(); return; }
        request.end();
      } } } : {}),
      maxReconnectAttempts: -1,
      maxAuthFailureAttempts: 3,
      logger: createSdkLogger(this.log, botId, secret),
    });
    this.client = client;
    this.connectionOwnership = lease ? { botId, lease } : undefined;
    const closeRevoked = () => {
      if (this.client !== client) return;
      this.closeConnection();
      this.setStatus({ kind: "idle" });
    };
    lease?.signal.addEventListener("abort", closeRevoked, { once: true });
    this.releaseLeaseListener = () => lease?.signal.removeEventListener("abort", closeRevoked);
    let serverConflict = false;
    const ready = opts?.requireReady ? Promise.withResolvers<void>() : undefined;
    const readyTimeout = ready && setTimeout(() => ready.reject(new Error("WECOM_CONNECTION_FAILED")), 15_000);
    readyTimeout?.unref();
    if (ready) this.cancelStartup = () => ready.reject(new Error("WECOM_CONNECTION_REPLACED"));

    client.on("connected", () => {
      if (client.isConnected && (this.client !== client || this.generation !== generation)) {
        this.drain.retire(client);
        if (client.isConnected) client.disconnect();
      }
    });
    client.on("authenticated", () => {
      if (!this.isCurrent(client, generation)) return;
      serverConflict = false;
      this.lastAuthFailureReason = "";
      ready?.resolve();
      this.setStatus({ kind: "connected", appId: botId });
      if (this.announceNextOnline && !this.announcedOnline) {
        this.announceNextOnline = false;
        void this.drain.track(this.maybeAnnounceOnline(client, generation));
      }
    });
    client.on("reconnecting", () => {
      if (!this.isCurrent(client, generation)) return;
      this.setStatus({ kind: "connecting" });
    });
    client.on("disconnected", (reason) => {
      if (!this.isCurrent(client, generation)) return;
      ready?.reject(new Error("WECOM_CONNECTION_FAILED"));
      this.log.warn("connection disconnected", sanitizeReason(reason));
      if (serverConflict) return;
      this.setStatus({ kind: "connecting" });
    });
    client.on("error", (error) => {
      if (!this.isCurrent(client, generation)) return;
      ready?.reject(new Error("WECOM_CONNECTION_FAILED"));
      this.log.warn("connection error", safeError(error));
      const code = errorCode(error);
      if (/^Authentication failed:/iu.test(error.message)) {
        this.lastAuthFailureReason = formatAuthFailureReason(error.message);
      }
      this.setStatus({
        kind: "error",
        reason:
          code === "WS_AUTH_FAILURE_EXHAUSTED"
            ? this.lastAuthFailureReason || authFailedHint()
            : this.lastAuthFailureReason || sanitizeReason(error.message),
      });
    });
    client.on("event.disconnected_event", () => {
      if (!this.isCurrent(client, generation)) return;
      serverConflict = true;
      this.setStatus({ kind: "conflict", appId: botId });
    });
    client.on("event.enter_chat", (frame) => {
      if (this.isCurrent(client, generation)) void this.drain.track(this.handleEnterChat(frame, client, generation));
    });
    client.on("event.template_card_event", (frame) => {
      if (this.isCurrent(client, generation)) void this.drain.track(this.handleTemplateCardEvent(frame, client, generation));
    });
    client.on("message.text", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processText(frame, client, generation),
      ),
    );
    client.on("message.image", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processImage(frame, client, generation),
      ),
    );
    client.on("message.mixed", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processMixed(frame, client, generation),
      ),
    );
    client.on("message.voice", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processVoice(frame, client, generation),
      ),
    );
    client.on("message.file", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processFile(frame, client, generation),
      ),
    );
    client.on("message.video", (frame) =>
      this.isCurrent(client, generation) && this.queueInbound(frame, () =>
        this.processVideo(frame, client, generation),
      ),
    );
    try {
      beforeConnect?.(client);
      lease?.assertCurrent();
      client.connect();
      if (ready) await ready.promise;
      if (ready && !this.isCurrent(client, generation)) throw new Error("WECOM_CONNECTION_REPLACED");
    } catch (error) {
      if (ready) void ready.promise.catch(() => {});
      if (this.client === client && this.generation === generation) {
        if (this.isCurrent(client, generation)) {
          this.closeConnection();
          const reason = sanitizeReason(
            error instanceof Error ? error.message : String(error),
          );
          this.log.warn("connection start failed", safeError(error));
          this.setStatus({ kind: "error", reason });
        } else {
          closeRevoked();
        }
      }
      if (beforeConnect || ready) throw error;
    } finally {
      clearTimeout(readyTimeout);
      if (this.generation === generation && ready) this.cancelStartup = undefined;
    }
  }

  private async maybeAnnounceOnline(
    client: WSClient,
    generation: number,
  ): Promise<void> {
    if (
      !this.lifecycleAnnouncement ||
      !this.ownerUserId ||
      this.options.shouldAnnounceLifecycle?.() !== true ||
      !this.isCurrent(client, generation)
    ) {
      return;
    }
    this.announcedOnline = true;
    try {
      await client.sendMessage(this.ownerUserId, {
        msgtype: "markdown",
        markdown: {
          content: tt(
            "imBot.text.transport.wecom.lifecycleOnline",
            "🟢 Cindy 企业微信机器人已上线，发消息即可开始对话。",
          ),
        },
      });
    } catch (error) {
      this.log.warn("failed to send online lifecycle notice", safeError(error));
    }
  }

  private async maybeAnnounceOffline(): Promise<void> {
    if (
      !this.announcedOnline ||
      !this.lifecycleAnnouncement ||
      !this.ownerUserId ||
      this.options.shouldAnnounceLifecycle?.() !== true ||
      !this.client ||
      !this.client.isConnected
    ) {
      return;
    }
    try {
      await Promise.race([
        this.client.sendMessage(this.ownerUserId, {
          msgtype: "markdown",
          markdown: {
            content: tt(
              "imBot.text.transport.wecom.lifecycleOffline",
              "⚪ Cindy 企业微信机器人已下线。",
            ),
          },
        }),
        delay(1_500),
      ]);
    } catch (error) {
      this.log.warn("failed to send offline lifecycle notice", safeError(error));
    }
  }

  private async handleEnterChat(
    frame: WecomEnterChatFrame,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    if (!this.isCurrent(client, generation)) return;
    const body = frame.body;
    if (!body || body.chattype === "group") return;
    const sender = body.from?.userid?.trim();
    if (!sender) return;
    if (this.ownerUserId && sender !== this.ownerUserId) return;
    if (typeof client.replyWelcome !== "function") return;

    const welcomeText = this.ownerUserId
      ? tt(
          "imBot.text.transport.wecom.welcomeBound",
          "你好！Cindy 企业微信机器人已就绪，直接发消息就能开始，发送 /help 查看全部命令。",
        )
      : tt(
          "imBot.text.transport.wecom.welcomeUnbound",
          "你好！发一条消息即可完成本机用户绑定并开始使用 Cindy，发送 /help 查看全部命令。",
        );
    try {
      await client.replyWelcome(frame, {
        msgtype: "text",
        text: { content: welcomeText },
      });
    } catch (error) {
      this.log.warn("failed to send enter_chat welcome", safeError(error));
    }
  }

  private async handleTemplateCardEvent(
    frame: WecomCardEventFrame,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    if (!this.isCurrent(client, generation)) return;
    const body = frame.body;
    if (!body || !body.msgid || this.hasSeen(body.msgid)) return;
    const taskId = body.event?.task_id?.trim();
    const eventKey = body.event?.event_key?.trim();
    const actorId = body.from?.userid?.trim();
    if (!taskId || !eventKey || !actorId) return;

    const record = this.cardRegistry.get(taskId);
    if (!record) return;

    const isOwner = Boolean(this.ownerUserId && actorId === this.ownerUserId);
    const isDesignatedRespondent = Boolean(
      !record.deliveredToOwnerDm &&
        record.questionRespondentId &&
        actorId === record.questionRespondentId,
    );
    if (!isOwner && !isDesignatedRespondent) return;

    const parsedKey = parseWecomButtonKey(eventKey);
    if (!parsedKey) return;

    if (parsedKey.kind === "page") {
      const spec = record.spec;
      const built = buildWecomTemplateCard(withOwnerDmNote(spec, record.ownerDmNote), taskId, parsedKey.page);
      if (typeof client.updateTemplateCard === "function") {
        try {
          await client.updateTemplateCard(frame, built.card);
          record.displayedSpec = spec;
        } catch (error) {
          this.log.warn("failed to paginate template card", safeError(error));
        }
      }
      return;
    }

    const button = record.displayedSpec.buttons[parsedKey.index];
    if (!button || !record.spec.buttons.some(
      (candidate) => candidate.id === button.id && isDeepStrictEqual(candidate.payload, button.payload),
    )) return;

    record.pendingEventFrame = { frame, receivedAt: this.now() };
    const event: IMCardActionEvent = {
      actorId,
      actorIsOwner: isOwner,
      channelName: this.name,
      senderId: record.lane,
      chatId: record.chatId,
      messageId: taskId,
      buttonId: button.id,
      payload: { ...(button.payload ?? {}) },
    };
    for (const handler of this.cardActionHandlers) handler(event);
  }

  private async processText(
    frame: WsFrame<TextMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => ({
      text: frame.body?.text.content ?? "",
      attachments: [],
      unsupported: [],
    }));
  }

  private async processImage(
    frame: WsFrame<ImageMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => {
      const image = frame.body?.image;
      if (!image) return unsupportedPayload("image", "图片内容缺失");
      const staged = await this.downloadImage(
        client,
        generation,
        frame.body!.msgid,
        0,
        image,
      );
      return staged
        ? {
            text: "",
            attachments: [staged.attachment],
            unsupported: [],
            discard: staged.discard,
          }
        : unsupportedPayload("image:download-failed", "图片下载失败");
    });
  }

  private async processMixed(
    frame: WsFrame<MixedMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => {
      const text: string[] = [];
      const attachments: IMAttachment[] = [];
      const unsupported: IMUnsupportedEntry[] = [];
      const discards: Array<() => Promise<void>> = [];
      for (const [index, item] of (
        frame.body?.mixed.msg_item ?? []
      ).entries()) {
        if (item.msgtype === "text") {
          if (item.text?.content) text.push(item.text.content);
          continue;
        }
        if (item.msgtype === "image" && item.image) {
          const staged = await this.downloadImage(
            client,
            generation,
            frame.body!.msgid,
            index,
            item.image,
          );
          if (staged) {
            attachments.push(staged.attachment);
            if (staged.discard) discards.push(staged.discard);
          } else {
            unsupported.push({
              type: "image:download-failed",
              label: "图片下载失败",
            });
          }
        }
      }
      return {
        text: text.join("\n"),
        attachments,
        unsupported,
        discard: combineDiscards(discards),
      };
    });
  }

  private async processVoice(
    frame: WsFrame<VoiceMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => ({
      text: frame.body?.voice.content ?? "",
      attachments: [],
      unsupported: frame.body?.voice.content
        ? []
        : [{ type: "voice:empty", label: "语音未能识别为文字" }],
    }));
  }

  private async processFile(
    frame: WsFrame<FileMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => {
      const file = frame.body?.file;
      if (!file) return unsupportedPayload("file", "文件内容缺失");
      const result = await this.downloadInboundFile(
        client,
        generation,
        `${frame.body!.msgid}:file`,
        file,
      );
      if (result.ok) {
        return {
          text: "",
          attachments: [result.staged.attachment],
          unsupported: [],
          discard: result.staged.discard,
        };
      }
      return unsupportedPayload(result.type, result.label);
    });
  }

  private async downloadInboundFile(
    client: WSClient,
    generation: number,
    mediaToken: string,
    file: { url: string; aeskey?: string },
  ): Promise<
    | { ok: true; staged: StagedMedia }
    | { ok: false; type: string; label: string }
  > {
    if (!this.host.files && !this.host.media) {
      return { ok: false, type: "file:unsupported", label: "文件暂不支持" };
    }
    try {
      const downloaded = await client.downloadFile(file.url, file.aeskey);
      if (!this.isCurrent(client, generation)) {
        return { ok: false, type: "file:stale", label: "文件下载已取消" };
      }
      const normalizedName = normalizeWecomFilename(downloaded.filename);
      const originalName = safeWecomFilename(downloaded.filename);
      const classified = classifyInboundAttachment(
        mimeTypeForFilename(normalizedName),
        normalizedName,
      );
      if (classified.kind !== "file") {
        if (downloaded.buffer.length > MAX_MEDIA_BYTES) {
          return {
            ok: false,
            type: "file:oversize",
            label: `文件超过大小上限：${originalName}`,
          };
        }
        const media = this.host.media;
        const store =
          classified.kind === "image"
            ? media &&
              ((params: Parameters<typeof media.cacheImage>[0]) =>
                media.cacheImage({ ...params, staging: true }))
            : media?.cacheMedia?.bind(media);
        if (!store) {
          return {
            ok: false,
            type: "file:unsupported-media",
            label: `媒体文件暂不支持：${originalName}`,
          };
        }
        let stored: {
          absPath: string;
          url: string;
          mimeType?: string;
          discard?: () => Promise<void>;
        };
        try {
          stored = await store({
            integration: "wecom",
            token: mediaToken,
            buffer: downloaded.buffer,
            mimeType: classified.mimeType,
          });
        } catch {
          return {
            ok: false,
            type: "file:unsupported-media",
            label: `媒体格式暂不支持：${originalName}`,
          };
        }
        if (!this.isCurrent(client, generation)) {
          await this.discardStagedMedia(stored.discard);
          return { ok: false, type: "file:stale", label: "文件下载已取消" };
        }
        return {
          ok: true,
          staged: {
            attachment: {
              kind: classified.kind === "image" ? "image" : "file",
              absPath: stored.absPath,
              originalName,
              mimeType: stored.mimeType ?? classified.mimeType,
              url: stored.url,
            },
            discard: stored.discard,
          },
        };
      }
      const files = this.host.files;
      if (!files) {
        return { ok: false, type: "file:unsupported", label: "文件暂不支持" };
      }
      const { discard, ...staged } = await stageWecomDownload({
        files,
        buffer: downloaded.buffer,
        filename: downloaded.filename,
        shouldKeep: () => this.isCurrent(client, generation),
      });
      return {
        ok: true,
        staged: {
          attachment: { kind: "file", ...staged },
          discard,
        },
      };
    } catch (error) {
      this.log.warn("failed to stage inbound file", safeError(error));
      return { ok: false, type: "file:download-failed", label: "文件下载失败" };
    }
  }

  private async processVideo(
    frame: WsFrame<VideoMessage>,
    client: WSClient,
    generation: number,
  ): Promise<void> {
    await this.emitInbound(frame, client, generation, async () => {
      const video = frame.body?.video;
      if (!video) return unsupportedPayload("video", "视频内容缺失");
      const cacheMedia = this.host.media?.cacheMedia;
      if (!cacheMedia) {
        return unsupportedPayload("video:unsupported", "视频暂不支持");
      }
      try {
        const downloaded = await client.downloadFile(video.url, video.aeskey);
        if (!this.isCurrent(client, generation)) {
          return unsupportedPayload("video:stale", "视频下载已取消");
        }
        const normalizedName = normalizeWecomFilename(
          downloaded.filename,
          ".mp4",
        );
        const originalName = safeWecomFilename(downloaded.filename, ".mp4");
        const stored = await cacheMedia({
          integration: "wecom",
          token: `${frame.body!.msgid}:video`,
          buffer: downloaded.buffer,
          mimeType: nativeMediaMime(normalizedName, "av", "video/mp4"),
        });
        if (!this.isCurrent(client, generation)) {
          await this.discardStagedMedia(stored.discard);
          return unsupportedPayload("video:stale", "视频下载已取消");
        }
        return {
          text: "",
          attachments: [
            {
              kind: "file",
              absPath: stored.absPath,
              originalName,
              mimeType: stored.mimeType,
              url: stored.url,
            },
          ],
          unsupported: [],
          discard: stored.discard,
        };
      } catch (error) {
        this.log.warn("failed to stage inbound video", safeError(error));
        return unsupportedPayload("video:download-failed", "视频下载失败");
      }
    });
  }

  private async resolveQuote(
    body: BaseMessage,
    client: WSClient,
    generation: number,
  ): Promise<{
    replyContext: IMMessageEvent["replyContext"] | null;
    attachments: IMAttachment[];
    discard?: () => Promise<void>;
  }> {
    const quote = body.quote;
    if (!quote) return { replyContext: null, attachments: [] };
    const mixedText =
      quote.mixed?.msg_item
        .filter((item) => item.msgtype === "text")
        .map((item) => item.text?.content ?? "")
        .filter(Boolean)
        .join("\n") ?? "";
    const text = quote.text?.content ?? quote.voice?.content ?? mixedText;

    const quoteAttachments: IMAttachment[] = [];
    const discards: Array<() => Promise<void>> = [];
    let unavailableCount = 0;
    let remainingBudget = MAX_QUOTED_ATTACHMENTS;

    const tryDownloadImage = async (
      image: { url: string; aeskey?: string },
      slot: number,
    ) => {
      if (remainingBudget <= 0) {
        unavailableCount += 1;
        return;
      }
      remainingBudget -= 1;
      const staged = await this.downloadImage(
        client,
        generation,
        `${body.msgid}:quote`,
        slot,
        image,
      );
      if (staged) {
        quoteAttachments.push(staged.attachment);
        if (staged.discard) discards.push(staged.discard);
      } else {
        unavailableCount += 1;
      }
    };

    if (quote.image?.url) {
      await tryDownloadImage(quote.image, 0);
    }
    if (quote.mixed?.msg_item) {
      let slot = 1;
      for (const item of quote.mixed.msg_item) {
        if (item.msgtype === "image" && item.image?.url) {
          await tryDownloadImage(item.image, slot++);
        }
      }
    }
    if (quote.file?.url) {
      if (remainingBudget <= 0) {
        unavailableCount += 1;
      } else {
        remainingBudget -= 1;
        const result = await this.downloadInboundFile(
          client,
          generation,
          `${body.msgid}:quote-file`,
          quote.file,
        );
        if (result.ok) {
          quoteAttachments.push(result.staged.attachment);
          if (result.staged.discard) discards.push(result.staged.discard);
        } else {
          unavailableCount += 1;
        }
      }
    }

    const totalAttachments = quoteAttachments.length + unavailableCount;
    const fallbackText =
      quoteAttachments.length > 0
        ? `[引用包含 ${quoteAttachments.length} 个附件]`
        : unavailableCount > 0
          ? "[引用包含附件，本轮未提供文件内容]"
          : "[引用正文不可用]";

    return {
      replyContext: {
        author: "引用消息",
        text: text || fallbackText,
        ...(quoteAttachments.length > 0
          ? { attachmentCount: quoteAttachments.length }
          : {}),
        ...(unavailableCount > 0
          ? {
              unavailableAttachments: [
                `引用消息的 ${unavailableCount} 个附件未提供文件内容`,
              ],
            }
          : {}),
        ...(totalAttachments === 0 ? {} : {}),
      },
      attachments: quoteAttachments,
      discard: combineDiscards(discards),
    };
  }

  private async emitInbound(
    frame: WecomFrame,
    client: WSClient,
    generation: number,
    normalize: () => Promise<{
      text: string;
      attachments: IMAttachment[];
      unsupported: IMUnsupportedEntry[];
      discard?: () => Promise<void>;
    }>,
  ): Promise<void> {
    if (!this.isCurrent(client, generation)) return;
    const body = frame.body;
    if (!body || !body.msgid || !body.from?.userid || this.hasSeen(body.msgid))
      return;

    const sender = await this.acceptSender(body);
    if (!sender || !this.isCurrent(client, generation)) return;
    const lane =
      body.chattype === "group" && body.chatid
        ? encodeWecomGroupLane(body.chatid)
        : body.from.userid;
    this.enqueueFrame(lane, frame);

    let normalized: Awaited<ReturnType<typeof normalize>>;
    try {
      normalized = await normalize();
    } catch (error) {
      this.log.warn("failed to normalize inbound message", safeError(error));
      normalized = unsupportedPayload(body.msgtype, `${body.msgtype} 处理失败`);
    }
    const quoted = await this.resolveQuote(body, client, generation);
    const combinedDiscard = combineDiscards(
      [normalized.discard, quoted.discard].filter(
        (fn): fn is () => Promise<void> => Boolean(fn),
      ),
    );
    if (!this.isCurrent(client, generation)) {
      await this.discardStagedMedia(combinedDiscard);
      return;
    }

    const event: IMMessageEvent = {
      channelName: this.name,
      senderId: lane,
      chatId: body.chatid || body.from.userid,
      contextId: body.aibotid || this.botId,
      messageId: body.msgid,
      text: normalized.text,
      invoked: body.chattype === "group",
      attachments: [...normalized.attachments, ...quoted.attachments],
      unsupported: normalized.unsupported,
      ...(body.chattype === "group"
        ? {
            speaker: {
              id: body.from.userid,
              name: body.from.userid,
              isOwner: sender === "owner",
            },
          }
        : body.chattype === "single" && sender === "owner" ? { verifiedOwnerRespondentId: body.from.userid }
        : {}),
      ...(quoted.replyContext ? { replyContext: quoted.replyContext } : {}),
    };
    if (
      event.text.trim() &&
      event.attachments.length === 0 &&
      [...this.textInterceptors].some((handler) => handler(event))
    ) {
      return;
    }
    for (const handler of this.messageHandlers) handler(event);
  }

  private async discardStagedMedia(discard?: () => Promise<void>): Promise<void> {
    if (!discard) return;
    try {
      await discard();
    } catch (error) {
      this.log.warn("failed to discard stale inbound media", safeError(error));
    }
  }

  private async acceptSender(body: BaseMessage): Promise<"owner" | "member" | null> {
    if (await this.acceptOwner(body)) return "owner";
    if (!this.ownerUserId || body.chattype !== "group" || !body.chatid) return null;
    try {
      return this.options.admitMember?.(body.chatid) === true ? "member" : null;
    } catch {
      return null;
    }
  }

  private async acceptOwner(body: BaseMessage): Promise<boolean> {
    const sender = body.from.userid.trim();
    if (!sender) return false;
    if (this.ownerUserId) return sender === this.ownerUserId;
    if (body.chattype !== "single") return false;
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET_KEY), sender)) {
      this.log.warn("failed to persist first owner binding");
      return false;
    }
    this.ownerUserId = sender;
    this.broadcastStatus();
    return true;
  }

  private async downloadImage(
    client: WSClient,
    generation: number,
    messageId: string,
    index: number,
    image: { url: string; aeskey?: string },
  ): Promise<StagedMedia | null> {
    const token = `${messageId}:${index}`;
    const cached = await this.host.media?.getCachedImage("wecom", token, {
      shouldReuse: () => this.isCurrent(client, generation),
    });
    if (!this.isCurrent(client, generation)) return null;
    if (cached) {
      return {
        attachment: {
          kind: "image",
          absPath: cached.absPath,
          originalName: safeWecomFilename(
            undefined,
            extensionForMime(cached.mimeType),
          ),
          mimeType: cached.mimeType,
          url: cached.url,
        },
      };
    }
    if (!this.host.media) return null;
    try {
      const downloaded = await client.downloadFile(image.url, image.aeskey);
      if (!this.isCurrent(client, generation)) return null;
      const normalizedName = normalizeWecomFilename(
        downloaded.filename,
        ".jpg",
      );
      const filename = safeWecomFilename(downloaded.filename, ".jpg");
      const mimeType = nativeMediaMime(normalizedName, "image", "image/jpeg");
      const stored = await this.host.media.cacheImage({
        integration: "wecom",
        token,
        buffer: downloaded.buffer,
        mimeType,
        staging: true,
      });
      if (!this.isCurrent(client, generation)) {
        await this.discardStagedMedia(stored.discard);
        return null;
      }
      return {
        attachment: {
          kind: "image",
          absPath: stored.absPath,
          originalName: filename,
          mimeType: stored.mimeType ?? mimeType,
          url: stored.url,
        },
        discard: stored.discard,
      };
    } catch (error) {
      this.log.warn("failed to stage inbound image", safeError(error));
      return null;
    }
  }

  private async sendChunks(
    userId: string,
    chunks: string[],
    framePreference: "newest" | "oldest" | "none" = "newest",
    assertCurrent?: () => void,
  ): Promise<{ messageId: string }> {
    const client = this.requireConnectedClient();
    const generation = this.generation;
    const assertDelivery = () => {
      assertCurrent?.();
      if (!client.isConnected || !this.isCurrent(client, generation)) throw new Error("WECOM_NOT_CONNECTED");
    };
    const lane = decodeWecomLane(userId);
    const firstId = randomUUID();
    const frame =
      framePreference === "none"
        ? null
        : framePreference === "oldest"
          ? this.claimOldestFrame(userId)
          : this.claimNewestFrame(userId);

    await sendTextChunks(chunks, async (chunk, index) => {
      if (index === 0 && frame) {
        assertDelivery();
        try {
          await client.replyStream(frame, firstId, chunk, true);
          return;
        } catch (error) {
          if (
            isReplyAckTimeoutError(error) &&
            client.isConnected &&
            this.isCurrent(client, generation)
          ) {
            assertDelivery();
            try {
              await client.replyStream(frame, firstId, chunk, true);
              return;
            } catch (retryError) {
              this.log.warn(
                "passive text reply retry failed; using active send",
                safeError(retryError),
              );
            }
          } else {
            this.log.warn(
              "passive text reply failed; using active send",
              safeError(error),
            );
          }
        }
      }
      assertDelivery();
      await client.sendMessage(lane.targetId, {
        msgtype: "markdown",
        markdown: { content: chunk },
      });
    });
    return { messageId: firstId };
  }

  private async sendFinalChunks(
    userId: string,
    chunks: string[],
    response: PendingResponse | null,
    deliveryCurrent?: () => boolean,
  ): Promise<{ messageId: string }> {
    const client = this.requireConnectedClient();
    const generation = this.generation;
    const lane = decodeWecomLane(userId);
    const messageId = response?.streamId ?? randomUUID();
    let start = 0;

    if (
      response?.frame &&
      response.passiveStarted &&
      this.now() - response.startedAt < STREAM_SAFE_TIMEOUT_MS
    ) {
      const firstChunk = chunks[0] ?? " ";
      try {
        await client.replyStream(
          response.frame,
          response.streamId,
          firstChunk,
          true,
        );
        start = 1;
      } catch (error) {
        if (
          isReplyAckTimeoutError(error) &&
          client.isConnected &&
          this.isCurrent(client, generation) &&
          (!deliveryCurrent || deliveryCurrent())
        ) {
          try {
            await client.replyStream(
              response.frame,
              response.streamId,
              firstChunk,
              true,
            );
            start = 1;
          } catch (retryError) {
            this.log.warn(
              "passive stream finalization retry failed; using active send",
              safeError(retryError),
            );
          }
        } else {
          this.log.warn(
            "passive stream finalization failed; using active send",
            safeError(error),
          );
        }
      }
    }

    for (let index = start; index < chunks.length; index += 1) {
      if (deliveryCurrent && !deliveryCurrent()) break;
      await client.sendMessage(lane.targetId, {
        msgtype: "markdown",
        markdown: { content: chunks[index]! },
      });
    }
    return { messageId };
  }

  private requireConnectedClient(): WSClient {
    if (!this.client || !this.client.isConnected)
      throw new Error("WECOM_NOT_CONNECTED");
    return this.client;
  }

  private rememberCard(record: CardRecord): void {
    this.cardRegistry.delete(record.taskId);
    this.cardRegistry.set(record.taskId, record);
    while (this.cardRegistry.size > CARD_REGISTRY_CAPACITY) {
      const oldest = this.cardRegistry.keys().next().value;
      if (oldest === undefined) break;
      this.cardRegistry.delete(oldest);
    }
  }

  private clearStreamTimers(state: ActiveStreamState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.closeTimer) {
      clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
  }

  private clearTransientRuntimeState(): void {
    for (const stream of this.activeStreams.values()) {
      this.clearStreamTimers(stream);
      stream.closed = true;
    }
    this.activeStreams.clear();
    this.outboundTurns.clear();
    this.cardRegistry.clear();
    this.pendingFrames.clear();
    this.pendingResponses.clear();
    this.inboundTails.clear();
    this.seenMessageIds.clear();
  }

  private queueInbound(
    frame: WecomFrame,
    operation: () => Promise<void>,
  ): void {
    const body = frame.body;
    const lane =
      body?.chattype === "group" && body.chatid
        ? `group:${body.chatid}`
        : `single:${body?.from?.userid ?? "unknown"}`;
    const previous = this.inboundTails.get(lane) ?? Promise.resolve();
    const current = previous
      .catch(() => {
      })
      .then(operation)
      .catch((error) => {
        this.log.warn("inbound message processing failed", safeError(error));
      });
    this.inboundTails.set(lane, this.drain.track(current));
    void current.finally(() => {
      if (this.inboundTails.get(lane) === current)
        this.inboundTails.delete(lane);
    });
  }

  private enqueueFrame(lane: string, frame: WecomFrame): void {
    const queue = this.pendingFrames.get(lane) ?? [];
    queue.push({ frame, receivedAt: this.now() });
    while (queue.length > CALLBACK_QUEUE_CAPACITY) queue.shift();
    this.pendingFrames.set(lane, queue);
  }

  private enqueueResponse(lane: string, response: PendingResponse): void {
    const queue = this.pendingResponses.get(lane) ?? [];
    queue.push(response);
    while (queue.length > CALLBACK_QUEUE_CAPACITY) queue.shift();
    this.pendingResponses.set(lane, queue);
  }

  private claimOldestResponse(lane: string): PendingResponse | null {
    const queue = this.pendingResponses.get(lane) ?? [];
    const found = queue.shift() ?? null;
    if (queue.length) this.pendingResponses.set(lane, queue);
    else this.pendingResponses.delete(lane);
    return found;
  }

  private claimNewestFrame(lane: string): WecomFrame | null {
    const queue = this.liveFrames(lane);
    const found = queue.pop()?.frame ?? null;
    this.updateFrameQueue(lane, queue);
    return found;
  }

  private claimOldestFrame(lane: string): WecomFrame | null {
    const queue = this.liveFrames(lane);
    const found = queue.shift()?.frame ?? null;
    this.updateFrameQueue(lane, queue);
    return found;
  }

  private liveFrames(lane: string): PendingFrame[] {
    const minimum = this.now() - CALLBACK_TTL_MS;
    return (this.pendingFrames.get(lane) ?? []).filter(
      (item) => item.receivedAt >= minimum,
    );
  }

  private updateFrameQueue(lane: string, queue: PendingFrame[]): void {
    if (queue.length) this.pendingFrames.set(lane, queue);
    else this.pendingFrames.delete(lane);
  }

  private hasSeen(messageId: string): boolean {
    if (this.seenMessageIds.has(messageId)) return true;
    this.seenMessageIds.add(messageId);
    while (this.seenMessageIds.size > DEDUPE_CAPACITY) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.seenMessageIds.delete(oldest);
    }
    return false;
  }

  private leaseCurrent(lease?: WecomRuntimeLease): boolean {
    try { lease?.assertCurrent(); return true; } catch { return false; }
  }

  private isCurrent(client: WSClient, generation: number): boolean {
    if (this.client !== client || this.generation !== generation || !this.leaseCurrent(this.connectionOwnership?.lease)) return false;
    return this.accountCurrent();
  }

  private accountCurrent(): boolean {
    const accountScope = this.host.accountScope;
    if (!accountScope) return true;
    return (
      this.accountToken !== NO_ACCOUNT_SCOPE &&
      this.accountToken !== null &&
      accountScope.isCurrent(this.accountToken)
    );
  }

  private broadcastStatus(): void {
    if (this.options.ipc !== false) {
      this.host.ipc.broadcast("wecomBot:status-changed", {
        status: this.status,
        botId: this.botId || null,
        ownerUserId: this.ownerUserId || null,
        lifecycleAnnouncement: this.lifecycleAnnouncement,
      });
    }
  }

  private setStatus(status: IMStatus): void {
    this.status = status;
    for (const handler of this.statusHandlers) handler(status);
    this.broadcastStatus();
  }

  private restoreSecret(key: string, attempted: string, previous: string | null): void {
    if (attempted === previous || this.host.secrets.read(key) !== attempted) return;
    if (previous === null) this.host.secrets.remove(key);
    else this.host.secrets.write(key, previous);
  }
}

function withOwnerDmNote(spec: InteractiveCardSpec, note?: string): InteractiveCardSpec {
  return note ? { ...spec, body: [note, spec.body.trim() || spec.title].filter(Boolean).join("\n\n") } : spec;
}

export function createWecomIM(host: IMHost, options?: WecomIMOptions): WecomIM {
  return new WecomIM(host, options);
}

function clampStreamPreview(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return " ";
  if (Buffer.byteLength(normalized, "utf8") <= STREAM_PREVIEW_MAX_BYTES) {
    return normalized;
  }
  const chunks = chunkWecomMarkdown(normalized);
  return `${chunks[0] ?? normalized.slice(0, 4_000)}\n\n…`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createSdkLogger(
  logger: Logger,
  botId: string,
  secret: string,
): NonNullable<WSClientOptions["logger"]> {
  const clean = (message: string) => redactSdkMessage(message, botId, secret);
  return {
    debug: (message) => logger.debug(clean(message)),
    info: (message) => logger.info(clean(message)),
    warn: (message) => logger.warn(clean(message)),
    error: (message) => logger.error(clean(message)),
  };
}

function redactSdkMessage(
  message: string,
  botId: string,
  secret: string,
): string {
  let redacted = String(message).replace(/https?:\/\/\S+/giu, "[url]");
  for (const value of [botId, secret]) {
    if (value) redacted = redacted.split(value).join("[redacted]");
  }
  return redacted.slice(0, 500);
}

function unsupportedPayload(type: string, label: string) {
  return {
    text: "",
    attachments: [] as IMAttachment[],
    unsupported: [{ type, label }],
  };
}

function combineDiscards(
  discards: Array<() => Promise<void>>,
): (() => Promise<void>) | undefined {
  if (discards.length === 0) return undefined;
  return async () => {
    const results = await Promise.allSettled(discards.map((discard) => discard()));
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
  };
}

function extensionForMime(mimeType: string): string {
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/gif") return ".gif";
  if (mimeType === "image/webp") return ".webp";
  return ".jpg";
}

function sanitizeReason(reason: string): string {
  return String(reason)
    .replace(/https?:\/\/\S+/giu, "[url]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .slice(0, 240);
}

function formatAuthFailureReason(message: string): string {
  const detail = sanitizeReason(message).replace(
    /^Authentication failed:\s*/iu,
    "",
  );
  return detail
    ? tt("imBot.text.transport.wecom.authFailedDetail", "企业微信鉴权失败：{{detail}}", { detail })
    : authFailedHint();
}

function safeError(error: unknown): { code: string; message: string } {
  return {
    code: errorCode(error),
    message: sanitizeReason(
      error instanceof Error ? error.message : String(error),
    ),
  };
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  return String(error.code);
}

function isReplyAckTimeoutError(error: unknown): boolean {
  return error instanceof Error && /Reply ack timeout/i.test(error.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
