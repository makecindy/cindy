import fs from "node:fs";
import path from "node:path";

import {
  DWClient,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";

import { BaseIM } from "../BaseIM.js";
import { ConnectionRetry } from "../connectionRetry.js";
import { cutMarkdownPrefix } from "../feishu/cardSplit.js";
import type { ChannelIM, ImFinalOutput } from "../channelIM.js";
import type {
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from "../types.js";
import {
  DingTalkApiClient,
  MAX_DINGTALK_IMAGE_BYTES,
  type DingTalkFetch,
  type DingTalkOutboundTarget,
} from "./api.js";
import { decodeLaneUserId, encodeLaneUserId } from "./codec.js";
import {
  imageAttachment,
  parseInboundContent,
  parseInboundEnvelope,
  type DingTalkInboundEnvelope,
} from "./inbound.js";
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
const CONNECTION_ERROR_CODES = [
  "DINGTALK_AUTH_FAILED",
  "DINGTALK_NETWORK_FAILED",
  "DINGTALK_STREAM_CONNECTION_FAILED",
] as const;

type MessageHandler = (event: IMMessageEvent) => void;
type StatusHandler = (status: IMStatus) => void;
type DingTalkConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

export interface DingTalkStreamClient {
  readonly connected: boolean;
  readonly registered: boolean;
  readonly config: { autoReconnect?: boolean };
  registerCallbackListener(
    topic: string,
    callback: (message: DWClientDownStream) => void,
  ): DingTalkStreamClient;
  connect(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, result: unknown): void;
}

export interface DingTalkIMOptions {
  /** 凭证键名前缀(伙伴自有连接各一个, 缺省空 = 设置页那份)。 */
  secretKeyPrefix?: string;
  /** 是否注册 `dingtalkBot:*` 设置卡 IPC 并广播状态(缺省 true; 伙伴连接关掉)。 */
  ipc?: boolean;
  fetcher?: DingTalkFetch;
  clientFactory?: (credentials: {
    appKey: string;
    appSecret: string;
  }) => DingTalkStreamClient;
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
  parse(text: string): T | null;
  resolve(value: T): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class DingTalkIM extends BaseIM implements ChannelIM {
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly targetByUserId = new Map<string, DingTalkOutboundTarget>();
  private readonly laneQueues = new Map<string, Promise<void>>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly pendingReplies = new Map<string, PendingReply>();

  private status: IMStatus = { kind: "idle" };
  private client: DingTalkStreamClient | null = null;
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
  }

  async init(): Promise<void> {
    const credentials = this.readCredentials();
    this.ownerUserId =
      this.host.secrets.read(this.key(OWNER_USER_ID_SECRET))?.trim() ?? "";
    if (!credentials) {
      this.setStatus({ kind: "idle" });
      return;
    }
    try {
      await this.connect(credentials);
    } catch {
      // connect publishes the failure and schedules recovery for saved credentials.
    }
  }

  async dispose(): Promise<void> {
    this.connectionRetry.reset();
    this.connectionVersion += 1;
    this.stopStatusMonitor();
    this.client?.disconnect();
    this.client = null;
    this.api?.close();
    this.api = null;
    this.targetByUserId.clear();
    this.laneQueues.clear();
    this.seenMessageIds.clear();
    this.rejectPendingReplies("DINGTALK_DISCONNECTED");
    this.setStatus({ kind: "idle" });
  }

  /** 本实例的 secret 键名(见 DingTalkIMOptions.secretKeyPrefix)。 */
  private key(base: string): string {
    return `${this.options.secretKeyPrefix ?? ""}${base}`;
  }

  /** TOFU 认定的主人(首个私聊发言人); 还没人私聊过时为空串。 */
  getOwnerUserId(): string {
    return this.ownerUserId;
  }

  /**
   * 直接认定主人(不等首个私聊): 宿主把设置页那份个人 bot 移给伙伴时带上原主人,
   * 避免 TOFU 在迁移后换人。须在 saveCredentials 之后调用(换 AppKey 会清主人)。
   * 写不进安全存储时返回 false, 内存态不变。
   */
  presetOwnerUserId(ownerUserId: string): boolean {
    const next = ownerUserId.trim();
    if (!next) return false;
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET), next)) return false;
    this.ownerUserId = next;
    return true;
  }

  /**
   * 保存凭证并建连(设置卡与伙伴连接共用): 先连通再落盘, 连不上抛错并回滚到
   * 之前的凭证。
   */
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

  /** 断开并清掉本实例的全部凭证(含 TOFU 主人)。 */
  clearCredentials(): Promise<void> {
    return this.clearAndDisconnect();
  }

  registerIpc(): void {
    // 伙伴自有连接不注册设置卡 IPC(通道名固定, 第二份实例会重复注册)。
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

  onCardAction(handler: (event: IMCardActionEvent) => void): () => void {
    void handler;
    return () => undefined;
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

  async sendText(userId: string, text: string): Promise<{ messageId: string }> {
    const api = this.requireApi();
    const target = this.resolveTarget(userId);
    const chunks = chunkText(text);
    for (const chunk of chunks) {
      await api.sendText(target, chunk);
    }
    return { messageId: `out:${Date.now().toString(36)}` };
  }

  sendMarkdownText(
    userId: string,
    markdown: string,
  ): Promise<{ messageId: string }> {
    return this.sendText(userId, markdown);
  }

  async sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
  ): Promise<SendFileResult> {
    void userId;
    void absPath;
    void displayName;
    return { ok: false, reason: "SEND_FAIL" };
  }

  sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
  ): Promise<{ messageId: string }> {
    void userId;
    void spec;
    return Promise.reject(new Error("DINGTALK_RICH_OUTPUT_UNSUPPORTED"));
  }

  updateInteractiveCard(
    messageId: string,
    spec: InteractiveCardSpec,
  ): Promise<void> {
    void messageId;
    void spec;
    return Promise.reject(new Error("DINGTALK_RICH_OUTPUT_UNSUPPORTED"));
  }

  patchMarkdownCard(messageId: string, markdown: string): Promise<void> {
    void messageId;
    void markdown;
    return Promise.reject(new Error("DINGTALK_RICH_OUTPUT_UNSUPPORTED"));
  }

  startStreamingText(
    userId: string,
    initial?: string,
    opts?: { threadTs?: string },
  ): Promise<StreamingTextHandle> {
    void userId;
    void initial;
    void opts;
    return Promise.reject(new Error("DINGTALK_RICH_OUTPUT_UNSUPPORTED"));
  }

  async commitFinal(output: ImFinalOutput): Promise<void> {
    const api = this.requireApi();
    const target = this.resolveTarget(output.userId);
    const uploadedMedia: Array<{ mediaId: string; fallbackUrl?: string }> = [];

    for (const absPath of Array.from(new Set(output.mediaAbsPaths ?? []))) {
      if (uploadedMedia.length >= MAX_OUTBOUND_IMAGES) break;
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
    const markdown = output.terminal === "done" ? analyzeMarkdown(text) : undefined;
    if (markdown?.supported) {
      // Keep unsent image references visible without embedding them. Native
      // images use the guarded upload path above.
      const escaped = escapeMarkdownImages(text, markdown);
      const chunks = escaped.literalFallback ? null : chunkMarkdownText(escaped.text, escaped.analysis);
      if (chunks) {
        for (const chunk of chunks) await api.sendMarkdown(target, chunk);
      } else {
        // Pathological delimiter nesting cannot fit its balancing markers in
        // one message. Preserve the reply through the existing text transport.
        await this.sendText(output.userId, text);
      }
    } else {
      await this.sendText(output.userId, text);
    }
    const failedRemoteUrls: string[] = [];
    for (const media of uploadedMedia) {
      try {
        await api.sendUploadedImage(target, media.mediaId);
      } catch {
        this.log.warn("dingtalk outbound image send failed");
        if (media.fallbackUrl) failedRemoteUrls.push(media.fallbackUrl);
      }
    }
    if (failedRemoteUrls.length > 0) {
      await this.sendText(output.userId, failedRemoteUrls.join("\n"));
    }
  }

  async requestTextReply<T>(
    userId: string,
    prompt: string,
    parse: (text: string) => T | null,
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

    const previous = this.readCredentials();
    const previousOwner = this.host.secrets.read(this.key(OWNER_USER_ID_SECRET));
    const version = this.connectionVersion + 1;
    try {
      await this.connect(credentials);
      if (!this.writeCredentials(credentials)) {
        throw new Error("DINGTALK_CREDENTIAL_SAVE_FAILED");
      }
      if (previous?.appKey !== credentials.appKey) {
        this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET));
        this.ownerUserId = "";
      }
      return this.getPublicState();
    } catch (error) {
      if (version !== this.connectionVersion) throw error;
      this.restoreSecret(this.key(APP_KEY_SECRET), previous?.appKey ?? null);
      this.restoreSecret(this.key(APP_SECRET_SECRET), previous?.appSecret ?? null);
      this.restoreSecret(this.key(OWNER_USER_ID_SECRET), previousOwner);
      this.ownerUserId = previousOwner?.trim() ?? "";
      if (previous) {
        try {
          await this.connect(previous);
        } catch {
          // The original error is more useful to the Settings surface.
        }
      } else {
        await this.stopConnection();
        this.setStatus({ kind: "idle" });
      }
      throw error;
    }
  }

  private async clearAndDisconnect(): Promise<void> {
    await this.stopConnection();
    this.host.secrets.remove(this.key(APP_KEY_SECRET));
    this.host.secrets.remove(this.key(APP_SECRET_SECRET));
    this.host.secrets.remove(this.key(OWNER_USER_ID_SECRET));
    this.ownerUserId = "";
    this.targetByUserId.clear();
    this.seenMessageIds.clear();
    this.rejectPendingReplies("DINGTALK_CREDENTIALS_CLEARED");
    this.setStatus({ kind: "idle" });
  }

  private async connect(credentials: Credentials, retrying = false): Promise<void> {
    const version = this.connectionVersion + (retrying ? 0 : 1);
    await this.stopConnection(!retrying);
    if (version !== this.connectionVersion) throw new Error("DINGTALK_CONNECTION_REPLACED");
    try {
      await this.openConnection(credentials, version);
      if (version !== this.connectionVersion) throw new Error("DINGTALK_CONNECTION_REPLACED");
      this.connectionRetry.reset();
    } catch (error) {
      if (version !== this.connectionVersion) throw error;
      const reason = safeConnectionError(error);
      this.setStatus({ kind: "error", reason });
      const saved = this.readCredentials();
      if (reason !== "DINGTALK_AUTH_FAILED" && saved?.appKey === credentials.appKey
        && saved?.appSecret === credentials.appSecret) {
        this.scheduleReconnect(credentials, version);
      }
      throw error;
    }
  }

  private scheduleReconnect(credentials: Credentials, version: number): void {
    this.connectionRetry.schedule(() => {
      if (version !== this.connectionVersion) return;
      void this.connect(credentials, true).catch(() => undefined);
    });
  }

  private async openConnection(credentials: Credentials, version: number): Promise<void> {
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
    if (version !== this.connectionVersion) {
      api.close();
      return;
    }
    const client = (this.options.clientFactory ?? defaultClientFactory)(
      credentials,
    );
    this.client = client;
    const closeAttempt = () => {
      if (this.client === client) this.client = null;
      client.disconnect();
      api.close();
    };
    client.config.autoReconnect = false;
    client.registerCallbackListener(TOPIC_ROBOT, (message) => {
      this.ackDownstream(client, message);
      if (version !== this.connectionVersion || this.client !== client) return;
      const accountToken = this.host.accountScope?.capture();
      if (this.host.accountScope && accountToken === null) return;
      void this.acceptDownstream(message, version, accountToken);
    });
    try {
      await client.connect();
    } catch {
      closeAttempt();
      throw createConnectionError("DINGTALK_STREAM_CONNECTION_FAILED");
    }
    if (version !== this.connectionVersion) {
      closeAttempt();
      throw new Error("DINGTALK_CONNECTION_REPLACED");
    }
    if (!client.connected) {
      closeAttempt();
      throw createConnectionError("DINGTALK_STREAM_CONNECTION_FAILED");
    }
    // Own retries here: the SDK retries every second with uncancellable timers.
    this.client = client;
    this.appKey = credentials.appKey;
    this.api = api;
    this.setStatus({ kind: "connected", appId: credentials.appKey });
    this.startStatusMonitor(version, credentials);
  }

  private async stopConnection(resetRetry = true): Promise<void> {
    if (resetRetry) this.connectionRetry.reset();
    if (resetRetry) this.connectionVersion += 1;
    this.stopStatusMonitor();
    const client = this.client;
    this.client = null;
    this.api?.close();
    this.api = null;
    client?.disconnect();
    if (resetRetry) {
      this.targetByUserId.clear();
      this.laneQueues.clear();
      this.seenMessageIds.clear();
      this.rejectPendingReplies("DINGTALK_CONNECTION_REPLACED");
    }
  }

  private startStatusMonitor(version: number, credentials: Credentials): void {
    this.stopStatusMonitor();
    this.statusTimer = setInterval(() => {
      if (version !== this.connectionVersion || !this.client) return;
      if (this.client.connected) {
        if (this.status.kind !== "connected") {
          this.setStatus({ kind: "connected", appId: this.appKey });
        }
      } else {
        if (this.status.kind === "connected") this.setStatus({ kind: "connecting" });
        this.scheduleReconnect(credentials, version);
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
      this.tryResolvePendingReply(userId, envelope.senderId, content.text)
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
        : {}),
      attachments,
      unsupported,
    };
    for (const handler of this.messageHandlers) {
      try {
        handler(event);
      } catch {
        // One consumer must not prevent the remaining subscribers from receiving the message.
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

  private tryResolvePendingReply(
    userId: string,
    senderId: string,
    text: string,
  ): boolean {
    // Explicit ordinary-question answers are handled by the shared Host gate, not a pending permission.
    if (/^\s*\[?Q[0-9a-f]{8}\]?\s+/i.test(text)) return false;
    const pending = this.pendingReplies.get(userId);
    if (!pending) return false;
    const lane = decodeLaneUserId(userId);
    if (lane && senderId !== this.ownerUserId) return true;
    const value = pending.parse(text);
    if (value === null) return true;
    this.pendingReplies.delete(userId);
    clearTimeout(pending.timer);
    pending.resolve(value);
    return true;
  }

  private claimOwner(senderId: string): boolean {
    if (!this.host.secrets.isAvailable()) return false;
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
        // Status fan-out is best effort.
      }
    }
  }

  private readCredentials(): Credentials | null {
    const appKey = this.host.secrets.read(this.key(APP_KEY_SECRET))?.trim() ?? "";
    const appSecret = this.host.secrets.read(this.key(APP_SECRET_SECRET))?.trim() ?? "";
    return appKey && appSecret ? { appKey, appSecret } : null;
  }

  private writeCredentials(credentials: Credentials): boolean {
    const previousKey = this.host.secrets.read(this.key(APP_KEY_SECRET));
    const previousSecret = this.host.secrets.read(this.key(APP_SECRET_SECRET));
    if (!this.host.secrets.write(this.key(APP_KEY_SECRET), credentials.appKey))
      return false;
    if (this.host.secrets.write(this.key(APP_SECRET_SECRET), credentials.appSecret))
      return true;
    this.restoreSecret(this.key(APP_KEY_SECRET), previousKey);
    this.restoreSecret(this.key(APP_SECRET_SECRET), previousSecret);
    return false;
  }

  private restoreSecret(key: string, value: string | null): void {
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

function defaultClientFactory(credentials: Credentials): DingTalkStreamClient {
  return new DWClient({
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

interface MarkdownChunkSpan {
  start: number;
  end: number;
  opening: string;
  closing: string;
}

interface MarkdownLinePrefix {
  source: string;
  lazyQuote: string;
  listPrefix?: string;
  paragraphContinuation?: boolean;
  literalMarker?: string;
}

interface MarkdownBlocks {
  boundaries: Set<number>;
  prefixes: Map<number, MarkdownLinePrefix>;
  code: Array<{ start: number; end: number; block: boolean }>;
  opaque: Array<{ start: number; end: number }>;
  emptyItems: Array<{ start: number; end: number }>;
}

function chunkMarkdownText(text: string, analysis = analyzeMarkdown(text)): string[] | null {
  const { blocks, formatting } = analysis;
  const chunks: string[] = [];
  // Atomic links and normal balancing may need an extra message, but must not
  // multiply requests without bound relative to the existing text transport.
  const maxChunks = Math.max(2, Math.ceil(text.length / OUTBOUND_CHUNK_SIZE) * 2);
  let activeFormatting: MarkdownChunkSpan[] = [];
  let start = 0;
  let continuationPrefix = "";
  let formattingIndex = 0;

  while (start < text.length) {
    const sourcePrefix = sourceMarkdownPrefix(text, start, text.slice(start), blocks.prefixes);
    const lazyQuoteLength = continuationPrefix ? 0 : (sourcePrefix.listPrefix ?? sourcePrefix.lazyQuote).length;
    const escapeLength = sourcePrefix.literalMarker?.match(/\D/g)?.length ?? 0;
    while (formatting[formattingIndex]?.start < start) formattingIndex += 1;
    // Filtering preserves analyzeMarkdown's source order for every chunk.
    const reopening = activeFormatting.map((span) => span.opening).join("");
    const maxSourceLength = Math.max(1, OUTBOUND_CHUNK_SIZE - reopening.length - continuationPrefix.length - lazyQuoteLength - escapeLength);
    let splitAt = text.length;
    if (text.length - start > maxSourceLength) {
      const cut = cutMarkdownPrefix(text.slice(start), (chunk) => chunk.length <= maxSourceLength,
        { maxLength: maxSourceLength, minimumLineLength: OUTBOUND_CHUNK_SIZE / 2 });
      splitAt = start + (cut?.chunk.length ?? maxSourceLength);
      splitAt = safeMarkdownChunkBoundary(splitAt, start, text, analysis);
    }

    const atBoundary = (end: number) => {
      const spans = [
        ...activeFormatting.filter((span) => span.start < end && span.end > start),
        ...formatting.slice(formattingIndex, markdownSpanIndex(formatting, end)),
      ];
      const closing = spans.filter((span) => end < span.end)
        .sort((left, right) => right.start - left.start)
        .map((span) => span.closing).join("");
      return {
        spans,
        closing,
        length: continuationPrefix.length + lazyQuoteLength + escapeLength + reopening.length + end - start + closing.length,
      };
    };
    let boundary = atBoundary(splitAt);
    while (splitAt > start && boundary.length > OUTBOUND_CHUNK_SIZE) {
      const nextSplitAt = safeMarkdownChunkBoundary(
        splitAt - (boundary.length - OUTBOUND_CHUNK_SIZE),
        start,
        text,
        analysis,
        true,
      );
      if (nextSplitAt >= splitAt) break;
      splitAt = nextSplitAt;
      boundary = atBoundary(splitAt);
    }
    if (splitAt <= start) {
      // A single Markdown token at the beginning of a chunk is kept intact.
      // Supported links are bounded below the DingTalk chunk limit.
      splitAt = safeMarkdownChunkBoundary(
        Math.min(text.length, start + OUTBOUND_CHUNK_SIZE),
        start,
        text,
        analysis,
      );
      boundary = atBoundary(splitAt);
    }

    const rawChunk = text.slice(start, splitAt);
    const chunk = formatMarkdownChunk(rawChunk, reopening, boundary.closing, continuationPrefix,
      sourcePrefix);
    if (splitAt <= start || chunk.length > OUTBOUND_CHUNK_SIZE || chunks.length >= maxChunks) return null;
    chunks.push(chunk);
    activeFormatting = boundary.spans.filter((span) => span.end > splitAt);
    start = splitAt;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const linePrefix = blocks.prefixes.get(lineStart);
    continuationPrefix = lineStart < start && text[start] !== "\n"
      ? (linePrefix ? linePrefix.listPrefix ?? linePrefix.lazyQuote + linePrefix.source : "")
      : "";
  }
  return chunks;
}

function formatMarkdownChunk(
  rawChunk: string,
  reopening: string,
  closing: string,
  continuationPrefix = "",
  sourcePrefix: MarkdownLinePrefix = { source: "", lazyQuote: "" },
): string {
  const leadingWhitespace = rawChunk.match(/^\s*/)?.[0] ?? "";
  const remainder = rawChunk.slice(leadingWhitespace.length);
  const trailingWhitespace = remainder.match(/\s*$/)?.[0] ?? "";
  const formattedText = remainder.slice(
    0,
    remainder.length - trailingWhitespace.length,
  );
  let blockPrefix = continuationPrefix ? "" : sourcePrefix.source;
  const padding = blockPrefix ? formattedText.slice(blockPrefix.length).match(/^[ \t]*/)?.[0] ?? "" : "";
  let contentOffset = blockPrefix.length;
  const reopenList = !continuationPrefix && sourcePrefix.listPrefix;
  if (!continuationPrefix && (sourcePrefix.lazyQuote || reopenList || sourcePrefix.paragraphContinuation)) {
    contentOffset += padding.length;
    if (reopenList) blockPrefix = reopenList;
  }
  else {
    blockPrefix += padding;
    contentOffset = blockPrefix.length;
  }
  const hasFormattedText = formattedText.length > contentOffset;
  // A new independent message has no paragraph before a lazy line. Its
  // original indentation would become code; omit that padding and retain any
  // quote/list prefix so the next message still presents a paragraph.
  const chunkWhitespace = !continuationPrefix && (sourcePrefix.lazyQuote || reopenList || sourcePrefix.paragraphContinuation)
    ? leadingWhitespace.replace(/[ \t]+$/, "")
    : leadingWhitespace;
  const content = formattedText.slice(contentOffset);
  const marker = sourcePrefix.literalMarker;
  const escapedContent = marker && content.startsWith(marker)
    ? marker.replace(/\D/g, "\\$&") + content.slice(marker.length)
    : content;
  return (
    continuationPrefix + chunkWhitespace + (continuationPrefix || reopenList ? "" : sourcePrefix.lazyQuote) +
    blockPrefix +
    (hasFormattedText ? reopening : "") +
    escapedContent +
    (hasFormattedText ? closing : "") +
    trailingWhitespace
  );
}

function markdownListPrefix(text: string): { length: number; marker: string; indent: number; empty: boolean } | undefined {
  const item = text.match(/^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)/);
  if (!item) return undefined;
  const empty = !text.slice(item[0].length).trim();
  // Excess padding is indented code, not part of the list's content column.
  const padding = empty || item[3].length > 4 ? 1 : item[3].length;
  return { length: item[1].length + item[2].length + padding, marker: item[2], indent: item[1].length, empty };
}

function sourceMarkdownPrefix(text: string, start: number, rawChunk: string, prefixes: MarkdownBlocks["prefixes"]): MarkdownLinePrefix {
  const contentStart = start + (rawChunk.match(/^\s*/)?.[0].length ?? 0);
  const lineStart = text.lastIndexOf("\n", contentStart - 1) + 1;
  const prefix = prefixes.get(lineStart);
  const offset = contentStart - lineStart;
  const atPrefix = prefix && (offset <= prefix.source.length || /^[ \t]*$/.test(text.slice(lineStart, contentStart)));
  return {
    source: prefix?.source.slice(offset) ?? "",
    lazyQuote: atPrefix ? prefix.lazyQuote : "",
    listPrefix: atPrefix && start > 0 ? prefix.listPrefix : undefined,
    paragraphContinuation: atPrefix && prefix.paragraphContinuation,
    literalMarker: atPrefix ? prefix.literalMarker : undefined,
  };
}

function markdownSpanIndex(spans: readonly { start: number }[], at: number, afterEqual = false): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle].start < at || (afterEqual && spans[middle].start === at)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function markdownSpanAt<T extends { start: number; end: number }>(spans: readonly T[], at: number, includeStart = false): T | undefined {
  // Atomic ranges are sorted and disjoint, including code nested in a link.
  const span = spans[markdownSpanIndex(spans, at, includeStart) - 1];
  return span && at < span.end ? span : undefined;
}

function mergeMarkdownSpans<T extends { start: number; end: number }>(spans: T[]): T[] {
  spans.sort((left, right) => left.start - right.start);
  let count = 0;
  for (const span of spans) {
    const previous = spans[count - 1];
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
    else spans[count++] = span;
  }
  spans.length = count;
  return spans;
}

function safeMarkdownChunkBoundary(
  boundary: number,
  chunkStart: number,
  text: string,
  analysis: ReturnType<typeof analyzeMarkdown>,
  preferBeforeDelimiter = false,
): number {
  const { links, formatting, delimiterRuns, delimiters } = analysis;
  let result = boundary;
  const maxAdjustments = links.length + formatting.length + 4;
  for (let attempts = 0; attempts < maxAdjustments; attempts += 1) {
    const escapeEnd = text[result] === "\n" && text[result - 1] === "\r" ? result - 1 : result;
    const escapedCharacter = text.charCodeAt(escapeEnd);
    const punctuation = (escapedCharacter >= 33 && escapedCharacter <= 47) ||
      (escapedCharacter >= 58 && escapedCharacter <= 64) ||
      (escapedCharacter >= 91 && escapedCharacter <= 96) ||
      (escapedCharacter >= 123 && escapedCharacter <= 126);
    if ((punctuation || escapedCharacter === 10 || escapedCharacter === 13) && markdownEscaped(text, escapeEnd)) {
      result = escapeEnd - 1 > chunkStart ? escapeEnd - 1 : result + 1;
      continue;
    }
    const run = markdownSpanAt(delimiterRuns, result);
    if (run) {
      result = run.start > chunkStart ? run.start : run.end;
      continue;
    }
    const link = markdownSpanAt(links, result);
    if (link) {
      const next = link.start > chunkStart ? link.start : link.end;
      if (next === result) return result;
      result = next;
      continue;
    }

    const delimiter = delimiters.get(result);
    if (delimiter) {
      const openingEnd = delimiter.start + delimiter.opening.length;
      const closingStart = delimiter.end - delimiter.closing.length;
      const tokenStart = result < openingEnd ? delimiter.start : closingStart;
      const matchedEnd = result < openingEnd ? openingEnd : delimiter.end;
      // A matched delimiter can consume only part of a raw run (e.g. **
      // closes strong text inside ***). Never move forward into that run:
      // doing so oscillates with the atomic-run adjustment above. The length
      // pass can instead back up into content before reopening the span.
      const rawRun = markdownSpanAt(delimiterRuns, tokenStart, true);
      const tokenEnd = Math.max(matchedEnd, rawRun?.end ?? matchedEnd);
      if (preferBeforeDelimiter && result >= closingStart) {
        const next = closingStart > chunkStart + 1
          ? closingStart - 1
          : delimiter.end;
        if (next === result) return result;
        result = next;
      } else {
        const next = tokenStart > chunkStart && result !== tokenStart ? tokenStart : tokenEnd;
        if (next === result) return result;
        result = next;
      }
      continue;
    }

    const lineStart = text.lastIndexOf("\n", result - 1) + 1;
    if (result < text.length && lineStart < result && text[result] !== "\n") {
      const sourceTail = text.slice(result, result + OUTBOUND_CHUNK_SIZE);
      const nextLine = sourceTail.split(/\r?\n/, 1)[0];
      const exposed = nextLine.trimStart();
      MARKDOWN_REFERENCE_DEFINITION.lastIndex = 0;
      const definition = exposed.startsWith("[") && MARKDOWN_REFERENCE_DEFINITION.test(sourceTail);
      if (startsMarkdownBlock(exposed) || markdownListPrefix(exposed) || exposed.startsWith(">") ||
        definition || /^(?: {4}| {0,3}\t)/.test(nextLine)) {
        let previous = result - 1;
        while (previous > chunkStart && /[ \t]/.test(text[previous])) previous -= 1;
        if (previous >= lineStart) {
          if (previous <= chunkStart) return chunkStart;
          result = previous;
          continue;
        }
      }
    }
    const before = text.charCodeAt(result - 1);
    const after = text.charCodeAt(result);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      result -= 1;
      continue;
    }
    return result;
  }
  // Exhausting safety adjustments is not a verified boundary. Let the caller
  // retain the complete reply through its existing plain-text fallback.
  return chunkStart;
}

function analyzeMarkdown(text: string, blocks = scanMarkdownBlocks(text), extraAtoms: MarkdownChunkSpan[] = []): {
  blocks: MarkdownBlocks;
  code: ReturnType<typeof scanMarkdownInline>["code"];
  opaque: ReturnType<typeof scanMarkdownInline>["opaque"];
  supported: boolean;
  links: MarkdownChunkSpan[];
  formatting: MarkdownChunkSpan[];
  delimiterRuns: Array<{ start: number; end: number }>;
  delimiters: Map<number, MarkdownChunkSpan>;
} {
  const { code, links: linksFound, atoms, opaque } = scanMarkdownInline(text, blocks);
  const blockBoundaries = blocks.boundaries;
  const syntax = maskMarkdownCode(text, [...code, ...opaque]);

  const formatting: MarkdownChunkSpan[] = [];
  const delimiterRuns: Array<{ start: number; end: number }> = [];
  type Opener = { start: number; remaining: number; canClose: boolean; position: number; live: boolean };
  type OpenerStack = { openers: Opener[]; buckets: Opener[][] };
  const active = new Map<string, OpenerStack>();
  const bucketKey = (opener: Opener) => Number(opener.canClose) * 3 + opener.remaining % 3;
  const discardAfter = (stack: OpenerStack, position: number) => {
    while (stack.openers.length > position) stack.openers.pop()!.live = false;
  };
  let linkIndex = 0;
  let codeIndex = 0;
  let opaqueIndex = 0;
  for (let index = 0; index < text.length; index += 1) {
    while (code[codeIndex] && code[codeIndex].end <= index) codeIndex += 1;
    if (code[codeIndex] && code[codeIndex].start <= index) {
      if (code[codeIndex].block) active.clear();
      index = code[codeIndex].end - 1;
      codeIndex += 1;
      continue;
    }
    while (opaque[opaqueIndex] && opaque[opaqueIndex].end <= index) opaqueIndex += 1;
    if (opaque[opaqueIndex] && opaque[opaqueIndex].start <= index) {
      index = opaque[opaqueIndex++].end - 1;
      continue;
    }
    const link = linksFound[linkIndex];
    if (link && index === link.start) {
      index = link.end - 1;
      linkIndex += 1;
      continue;
    }
    if (text[index] === "\n") {
      if (blockBoundaries.has(index)) active.clear();
      continue;
    }
    const marker = text[index];
    if (marker !== "*" && marker !== "_") continue;
    // A backslash escapes one punctuation character, not its entire run.
    if (markdownEscaped(text, index)) {
      if (text[index + 1] !== marker) continue;
      index += 1;
    }
    let runEnd = index + 1;
    while (text[runEnd] === marker) runEnd += 1;
    const beforeIndex = index - (index > 1 && /[\uDC00-\uDFFF]/.test(text[index - 1]) &&
      /[\uD800-\uDBFF]/.test(text[index - 2]) ? 2 : 1);
    const before = beforeIndex >= 0 ? String.fromCodePoint(text.codePointAt(beforeIndex)!) : "";
    const after = runEnd < text.length ? String.fromCodePoint(text.codePointAt(runEnd)!) : "";
    delimiterRuns.push({ start: index, end: runEnd });

    const beforeSpace = !before || /\s/.test(before);
    const afterSpace = !after || /\s/.test(after);
    const beforePunctuation = /[\p{P}\p{S}]/u.test(before);
    const afterPunctuation = /[\p{P}\p{S}]/u.test(after);
    const leftFlanking = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation);
    const rightFlanking = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation);
    const canOpen = leftFlanking && (marker !== "_" || !rightFlanking || beforePunctuation);
    const canClose = rightFlanking && (marker !== "_" || !leftFlanking || afterPunctuation);

    const stack = active.get(marker) ?? { openers: [], buckets: Array.from({ length: 6 }, () => []) };
    const { openers, buckets } = stack;
    let consumed = 0;
    if (canClose) {
      while (consumed < runEnd - index && openers.length > 0) {
        // All candidates in one bucket have the same rule-of-three result.
        // Keep only their newest live member instead of rescanning a rejected
        // prefix for each closer. Stale entries are removed at most once.
        let opener: Opener | undefined;
        const remaining = runEnd - index - consumed;
        for (let key = 0; key < buckets.length; key += 1) {
          const bucket = buckets[key];
          while (bucket.length && (!bucket[bucket.length - 1].live || bucketKey(bucket[bucket.length - 1]) !== key)) bucket.pop();
          const candidate = bucket[bucket.length - 1];
          if (!candidate || ((candidate.canClose || canOpen) &&
            (candidate.remaining + remaining) % 3 === 0 &&
            (candidate.remaining % 3 !== 0 || remaining % 3 !== 0))) continue;
          if (!opener || candidate.start > opener.start) opener = candidate;
        }
        if (!opener) break;
        discardAfter(stack, opener.position + 1);
        for (const [otherMarker, otherStack] of active) {
          if (otherMarker !== marker) {
            // Positions are ordered. Each discarded opener is popped once;
            // older unmatched openers need not be scanned for every match.
            while (otherStack.openers.length && otherStack.openers[otherStack.openers.length - 1].start >= opener.start) {
              otherStack.openers.pop()!.live = false;
            }
          }
        }
        // Consume the opening run from the inside out. A triple run can
        // close as ** then *, or as * then **, depending on the nesting.
        const width = Math.min(opener.remaining, runEnd - index - consumed, 2);
        const delimiter = marker.repeat(width);
        formatting.push({
          start: opener.start + opener.remaining - width,
          end: index + consumed + width,
          opening: delimiter,
          closing: delimiter,
        });
        const previousKey = bucketKey(opener);
        opener.remaining -= width;
        consumed += width;
        if (opener.remaining === 0) discardAfter(stack, openers.length - 1);
        else if (bucketKey(opener) !== previousKey) buckets[bucketKey(opener)].push(opener);
      }
    }
    if (consumed < runEnd - index && canOpen) {
      const opener = { start: index + consumed, remaining: runEnd - index - consumed, canClose, position: openers.length, live: true };
      openers.push(opener);
      buckets[bucketKey(opener)].push(opener);
    }
    active.set(marker, stack);
    index = runEnd - 1;
  }

  // The close delimiter order is the reverse of the open delimiter order for
  // nested formatting. Chunking walks spans by their opening position.
  formatting.sort((left, right) => left.start - right.start);
  // Preserve the old first-matching-span priority at each delimiter position.
  const delimiters = new Map<number, MarkdownChunkSpan>();
  for (const span of formatting) {
    for (let at = span.start + 1; at < span.start + span.opening.length; at += 1) {
      if (!delimiters.has(at)) delimiters.set(at, span);
    }
    for (let at = span.end - span.closing.length; at < span.end; at += 1) {
      if (!delimiters.has(at)) delimiters.set(at, span);
    }
  }
  const links = [...atoms, ...extraAtoms,
    ...[...code, ...blocks.emptyItems].map((range) => ({ ...range, opening: "", closing: "" }))];
  for (const [start, prefix] of blocks.prefixes) {
    if (!prefix.literalMarker) continue;
    const padding = text.slice(start + prefix.source.length).match(/^[ \t]*/)?.[0].length ?? 0;
    const markerStart = start + prefix.source.length + padding;
    // A complete code/link atom owns its contents, including literal markers
    // on continuation lines. Do not escape them or add a competing atom.
    if (markdownSpanAt(code, markerStart, true) || markdownSpanAt(linksFound, markerStart, true)) {
      delete prefix.literalMarker;
      continue;
    }
    links.push({ start: markerStart, end: markerStart + prefix.literalMarker.length, opening: "", closing: "" });
  }
  mergeMarkdownSpans(links);
  return {
    blocks,
    code,
    opaque,
    supported: /^[ \t]{0,3}(?:#{1,6}|>|[-+*]|\d+\.)[ \t]+\S/m.test(syntax) ||
      formatting.length > 0 || linksFound.length > 0 || blocks.emptyItems.some(({ start }) => {
        const end = syntax.indexOf("\n", start);
        return syntax.slice(start, end < 0 ? syntax.length : end).trim().length > 0;
      }),
    links,
    formatting,
    delimiterRuns,
    delimiters,
  };
}

function markdownEscaped(text: string, index: number): boolean {
  let slashes = 0;
  while (index > 0 && text[--index] === "\\") slashes += 1;
  return slashes % 2 === 1;
}

function isMarkdownFenceOpener(marker: string, info: string): boolean {
  return marker[0] !== "`" || !info.includes("`");
}

function expandMarkdownTabs(line: string): string {
  let extraColumns = 0;
  return line.replace(/\t/g, (_tab, index: number) => {
    const width = 4 - (index + extraColumns) % 4;
    extraColumns += width - 1;
    return " ".repeat(width);
  });
}

function isMarkdownThematicBreak(content: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(content);
}

function startsMarkdownBlock(content: string, setext = false): boolean {
  const fence = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  return /^ {0,3}#{1,6}(?:[ \t]+|$)/.test(content) ||
    (setext && /^ {0,3}(?:=+|-+)[ \t]*$/.test(content)) ||
    isMarkdownThematicBreak(content) ||
    Boolean(fence && isMarkdownFenceOpener(fence[1], fence[2]));
}

// Shared with inline ownership below; recognizing HTML never enables rendering.
const MARKDOWN_HTML_TOKEN = /<!--(?:-?>|[\s\S]*?-->)|<\/[a-zA-Z][\w:-]*\s*>|<[a-zA-Z][\w-]*(?:\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?)*?\s*\/?>|<\?[\s\S]*?\?>|<![a-zA-Z]+\s[\s\S]*?>|<!\[CDATA\[[\s\S]*?\]\]>/y;
const MARKDOWN_REFERENCE_DEFINITION = / {0,3}\[((?!\s*\])(?:\\[\s\S]|[^[\]\\])+)\]: *(?:\n[ \t]*)?([^<\s][^\s]*|<.*?>)(?:(?: +(?:\n[ \t]*)?| *\n[ \t]*)("(?:\\"?|[^"\\])*"|'[^'\n]*(?:\n[^'\n]+)*\n?'|\([^()]*\)))? *(?:\n+|$)/y;

function scanMarkdownBlocks(text: string, definitions?: MarkdownBlocks["opaque"]): MarkdownBlocks {
  const boundaries = new Set<number>();
  const prefixes: MarkdownBlocks["prefixes"] = new Map();
  const code: MarkdownBlocks["code"] = [];
  const opaque: MarkdownBlocks["opaque"] = definitions?.slice() ?? [];
  const referenceLines: Array<{ start: number; end: number; content: string; bodyOffset: number; eligible: boolean; breakBefore: boolean }> = [];
  let definitionIndex = 0;
  const emptyItems: MarkdownBlocks["emptyItems"] = [];
  let fence: { start: number; marker: string; length: number; quoteDepth: number; listDepth: number } | undefined;
  let rawHtml: { start: number; closer: RegExp; quoteDepth: number; listDepth: number } | undefined;
  let previous: { content: string; quoteDepth: number; listDepth: number; indentedCode: boolean; block: boolean } | undefined;
  const lists: Array<{ indent: number; markerColumn: number; marker: string; kind: string; quoteDepth: number; quoteColumn: number }> = [];
  let pendingEmpty: { span: MarkdownBlocks["emptyItems"][number]; depth: number; frame: (typeof lists)[number] } | undefined;
  let lastListPrefix: { tail: (typeof lists)[number]; quoteDepth: number; heading: string; value: string } | undefined;
  let quoteColumns = [0];
  let physicalListLimit = 0;
  const listColumn = (frame: (typeof lists)[number], marker = false): number =>
    (marker ? frame.markerColumn : frame.indent) - frame.quoteColumn +
    (quoteColumns[frame.quoteDepth] ?? frame.quoteColumn);
  const matchedListCount = (indent: number, quoteDepth: number): number => {
    let low = 0;
    let high = Math.min(lists.length, physicalListLimit);
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (lists[middle].quoteDepth <= quoteDepth && listColumn(lists[middle]) <= indent) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const enterQuote = (start: number, end: number, depth: number): void => {
    let low = 0;
    let high = Math.min(lists.length, physicalListLimit);
    while (low < high) {
      const middle = (low + high) >>> 1;
      const frame = lists[middle];
      if (frame.quoteDepth < depth || (frame.quoteDepth === depth && listColumn(frame) <= start)) low = middle + 1;
      else high = middle;
    }
    // A deeper quote cannot stand in for an intervening list that was not
    // physically continued. Exclude that entire old descendant chain.
    if (lists[low]?.quoteDepth === depth) physicalListLimit = low;
    quoteColumns[depth + 1] = end;
  };
  const listIndentForLine = (indent: number, quoteLength: number, quoteDepth: number): number => {
    const count = matchedListCount(indent, quoteDepth);
    // Missing quote markers may still form a lazy paragraph, but cannot
    // supply structural list indentation that promotes its text to a fence.
    // Choose the deepest surviving ancestor, retaining the original padding
    // after it for block classification. List ancestry is ordered by depth.
    return Math.max(quoteLength, count ? listColumn(lists[count - 1]) : 0);
  };
  const quotedListBase = (line: string, start: number, depth: number): { base: number; depth: number } => {
    let base = start;
    for (;;) {
      const quote = line.slice(base).match(/^(?: {0,3}>[ \t]?)+/)?.[0];
      if (!quote) return { base, depth };
      for (const marker of quote.matchAll(/>[ \t]?/g)) {
        enterQuote(base + marker.index, base + marker.index + marker[0].length, depth++);
      }
      base += quote.length;
      // A matched quote can expose another list, then another quote beyond
      // that list's padding (including wide ordered markers).
      base = listIndentForLine(base + (line.slice(base).match(/^[ \t]*/)?.[0].length ?? 0), base, depth);
    }
  };
  for (const line of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (!line[0]) continue;
    const referenceLine = { start: line.index, end: line.index + line[0].length,
      content: line[0].replace(/\r\n?$/, "\n"), bodyOffset: 0, eligible: false, breakBefore: false };
    if (!definitions) referenceLines.push(referenceLine);
    while (definitions?.[definitionIndex] && definitions[definitionIndex].end <= line.index) definitionIndex += 1;
    const definition = definitions?.[definitionIndex];
    if (definition && definition.start < line.index && line.index < definition.end) continue;
    const lineText = expandMarkdownTabs(line[0]);
    const quote = lineText.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? "";
    quoteColumns = [0];
    physicalListLimit = lists.length;
    let quoteDepth = 0;
    for (const marker of quote.matchAll(/>[ \t]?/g)) {
      enterQuote(marker.index, marker.index + marker[0].length, quoteDepth++);
    }
    let content = lineText.slice(quote.length).replace(/\r?\n$/, "");
    const indent = quote.length + (content.match(/^[ \t]*/)?.[0].length ?? 0);
    const base = listIndentForLine(indent, quote.length, quoteDepth);
    const physical = quotedListBase(lineText, base, quoteDepth);
    const contentColumn = physical.base + (lineText.slice(physical.base).match(/^[ \t]*/)?.[0].length ?? 0);
    referenceLine.breakBefore = physical.depth < (previous?.quoteDepth ?? 0) ||
      (Boolean(content.trim()) && matchedListCount(contentColumn, physical.depth) < lists.length);
    if (fence) {
      if (physical.depth < fence.quoteDepth || (content.trim() && matchedListCount(contentColumn, physical.depth) < fence.listDepth)) {
        code.push({ start: fence.start, end: line.index, block: true });
        fence = undefined;
        previous = undefined;
        boundaries.add(line.index - 1);
        lists.length = matchedListCount(contentColumn, physical.depth);
      } else {
        // Fence bodies do not introduce any new list containers.
        const closer = lineText.slice(physical.base).replace(/\r?\n$/, "")
          .match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
        if (closer && physical.depth === fence.quoteDepth && closer[1][0] === fence.marker &&
          closer[1].length >= fence.length && !closer[2].trim()) {
          code.push({ start: fence.start, end: line.index + line[0].length, block: true });
          fence = undefined;
          // The next line follows a completed block, not a paragraph.
          previous = { content: "", quoteDepth: physical.depth, listDepth: lists.length, indentedCode: false, block: true };
        }
        continue;
      }
    }
    if (rawHtml) {
      if (physical.depth < rawHtml.quoteDepth ||
        (content.trim() && matchedListCount(contentColumn, physical.depth) < rawHtml.listDepth)) {
        opaque.push({ start: rawHtml.start, end: line.index });
        rawHtml = undefined;
        previous = undefined;
        boundaries.add(line.index - 1);
        lists.length = matchedListCount(contentColumn, physical.depth);
      } else {
        if (rawHtml.closer.test(content)) {
          opaque.push({ start: rawHtml.start, end: line.index + line[0].length });
          rawHtml = undefined;
          previous = { content: "", quoteDepth: physical.depth, listDepth: lists.length, indentedCode: false, block: true };
        }
        continue;
      }
    }
    if (previous && content.trim() && (!previous.content.trim() ||
      previous.block || startsMarkdownBlock(content))) {
      lists.length = matchedListCount(contentColumn, physical.depth);
    }
    // List continuation indentation is a container, not an indented code
    // block. Keep all nesting levels so a four-space nested heading is seen.
    let containerIndent = base;
    content = content.slice(containerIndent - quote.length);
    let startsList = false;
    let literalMarker: string | undefined;
    let hasContainers = quote.length > 0;
    for (;;) {
      const nested = quotedListBase(lineText, containerIndent, quoteDepth);
      if (nested.depth > quoteDepth) {
        hasContainers = true;
        content = content.slice(nested.base - containerIndent);
        containerIndent = nested.base;
        quoteDepth = nested.depth;
      }
      if (isMarkdownThematicBreak(content)) break;
      const item = markdownListPrefix(content);
      if (!item) break;
      const marker = item.marker;
      const kind = /^\d/.test(marker) ? `ordered:${marker.at(-1)}` : `bullet:${marker}`;
      const markerColumn = containerIndent + item.indent;
      let markerLow = 0;
      let markerHigh = matchedListCount(Number.POSITIVE_INFINITY, quoteDepth);
      while (markerLow < markerHigh) {
        const middle = (markerLow + markerHigh) >>> 1;
        if (listColumn(lists[middle], true) < markerColumn) markerLow = middle + 1;
        else markerHigh = middle;
      }
      const activeList = markerLow < physicalListLimit ? lists[markerLow] : undefined;
      const continuesList = activeList && listColumn(activeList, true) === markerColumn &&
        activeList.kind === kind && activeList.quoteDepth === quoteDepth;
      // Only an ordered item numbered 1 can interrupt a paragraph. Other
      // numbers can still start a list after a block or continue an old list.
      if (!startsList && previous?.content.trim() && !previous.indentedCode && previous.quoteDepth >= quoteDepth &&
        !previous.block && !continuesList &&
        (item.empty || (/^\d/.test(marker) && !/^1[.)]$/.test(marker)))) {
        literalMarker = marker;
        break;
      }
      containerIndent += item.length;
      while (lists.length && (lists.length > physicalListLimit || listColumn(lists[lists.length - 1], true) >= markerColumn ||
        lists[lists.length - 1].quoteDepth > quoteDepth)) lists.pop();
      lists.push({ indent: containerIndent, markerColumn, marker, kind, quoteDepth, quoteColumn: quoteColumns[quoteDepth] ?? 0 });
      physicalListLimit = lists.length;
      content = content.slice(item.length);
      startsList = true;
    }
    if (definition?.start === line.index) {
      boundaries.add(line.index - 1);
      previous = { content: "", quoteDepth, listDepth: lists.length, indentedCode: false, block: true };
      continue;
    }
    // A Setext underline must belong to an existing paragraph in the same
    // physical quote/list containers; an isolated '=' is ordinary text.
    let column = 0;
    let offset = 0;
    while (column < containerIndent && offset < line[0].length) {
      column += line[0][offset++] === "\t" ? 4 - column % 4 : 1;
    }
    // Expand container indentation, but retain real tag/attribute whitespace.
    const htmlContent = line[0].slice(offset).replace(/\r?\n$/, "");
    const html = htmlContent.match(/^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i);
    const blockTag = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?= |\/?>|$)/i.test(htmlContent);
    const tagContent = htmlContent.replace(/^ {0,3}/, "");
    MARKDOWN_HTML_TOKEN.lastIndex = 0;
    const tag = /^ {0,3}<\/?[a-z][\w-]*(?=[\s/>])/i.test(htmlContent) ? MARKDOWN_HTML_TOKEN.exec(tagContent) : null;
    // Complete non-block tags start HTML blocks only outside a paragraph.
    // Their block grammar has stricter whitespace/name limits than inline HTML;
    // whitespace inside quoted attribute values remains literal content.
    const tagLayout = tag?.[0].replace(/"[^"]*"|'[^']*'/g, "") ?? "";
    const completeTag = tag && /^[ \t]*$/.test(tagContent.slice(tag[0].length)) &&
      (tag[0].startsWith("</") || !/[^\S ]/.test(tagLayout)) && (!previous?.content.trim() ||
      previous.block || previous.indentedCode || startsList || quoteDepth > previous.quoteDepth);
    const htmlCloser = html ? new RegExp(`</${html[1]}>`, "i")
      : /^ {0,3}<!--/.test(content) ? /-->/
        : /^ {0,3}<\?/.test(content) ? /\?>/
          : /^ {0,3}<!\[CDATA\[/.test(content) ? /\]\]>/
            : /^ {0,3}<![A-Z]/.test(content) ? />/
              : blockTag || completeTag ? /^[ \t]*$/ : undefined;
    const block = Boolean(htmlCloser) || startsMarkdownBlock(content, Boolean(previous && !startsList && previous.content.trim() &&
      !previous.block && !previous.indentedCode && previous.quoteDepth === quoteDepth &&
      previous.listDepth === matchedListCount(contentColumn, quoteDepth)));
    // Missing quote markers can be lazy paragraph continuation, including
    // indented text. Keep the logical depth until a real block interrupts it.
    let lazyQuote = "";
    if (previous && quoteDepth < previous.quoteDepth && !startsList && !previous.indentedCode &&
      previous.content.trim() && content.trim() && !previous.block && !block) {
      lazyQuote = "> ".repeat(previous.quoteDepth - quoteDepth);
      quoteDepth = previous.quoteDepth;
    }
    if (!lazyQuote && (block || (previous && quoteDepth !== previous.quoteDepth && !startsList))) {
      lists.length = matchedListCount(containerIndent + (content.match(/^[ \t]*/)?.[0].length ?? 0), quoteDepth);
    }
    // Apply this after lazy depth is resolved, including when a fence exit
    // cleared the previous paragraph. Keep only still-matched quote parents.
    while (lists.length && lists[lists.length - 1].quoteDepth > quoteDepth) lists.pop();
    const indentedCode = /^ {4}/.test(content) && (!previous || startsList || previous.indentedCode ||
      !previous.content.trim() || previous.block || quoteDepth !== previous.quoteDepth);
    if (previous && (!previous.content.trim() || !content.trim() || startsList ||
      previous.indentedCode || indentedCode ||
      quoteDepth > previous.quoteDepth ||
      previous.block || block)) {
      boundaries.add(line.index - 1);
    }
    if (indentedCode) {
      code.push({ start: line.index, end: line.index + line[0].length, block: true });
    } else {
      const closer = htmlCloser;
      const opener = content.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (closer) {
        // Terminating HTML blocks own their body through the terminator line
        // or physical container exit; ticks cannot pair across the block.
        boundaries.add(line.index - 1);
        if (closer.test(content)) opaque.push({ start: line.index, end: line.index + line[0].length });
        else rawHtml = { start: line.index, closer, quoteDepth, listDepth: lists.length };
      } else if (opener && isMarkdownFenceOpener(opener[1], opener[2])) {
        fence = { start: line.index, marker: opener[1][0], length: opener[1].length,
          quoteDepth, listDepth: lists.length };
      }
      if (!definitions && !closer && !fence) {
        // Retain newly entered container markers in the enclosing view: a
        // nested quote/list cannot supply the parent's optional title. Its
        // own definition may still start at the actual content offset.
        referenceLine.bodyOffset = startsList || physical.depth > (previous?.quoteDepth ?? 0) ? offset : 0;
        referenceLine.content = line[0].slice(offset - referenceLine.bodyOffset).replace(/\r\n?$/, "\n");
        referenceLine.eligible = !lazyQuote && (line.index === 0 || boundaries.has(line.index - 1));
      }
    }
    const headingPrefix = content.match(/^ {0,3}#{1,6}[ \t]+/)?.[0] ?? "";
    const paragraphContinuation = Boolean(previous && !lists.length && !startsList && !block && !indentedCode &&
      previous.content.trim() && !previous.block && previous.quoteDepth === quoteDepth && /^ {4}/.test(content));
    if (!indentedCode && /^ {4}/.test(content)) {
      const exposed = content.trimStart();
      literalMarker = markdownListPrefix(exposed)?.marker ??
        (startsMarkdownBlock(exposed) || exposed.startsWith(">") ? exposed.match(/^([`*~_-])\1*/)?.[0] ?? exposed[0] : undefined);
    }
    if (hasContainers || startsList || headingPrefix || lazyQuote || lists.length || paragraphContinuation || literalMarker) {
      const prefixColumns = containerIndent + headingPrefix.length;
      let column = 0;
      let end = 0;
      while (column < prefixColumns && end < line[0].length) {
        column += line[0][end++] === "\t" ? 4 - column % 4 : 1;
      }
      if (pendingEmpty && lists[pendingEmpty.depth - 1] !== pendingEmpty.frame) pendingEmpty = undefined;
      if (pendingEmpty && content.trim()) {
        // Keep the marker with its first actual continuation, not as an empty
        // item in one message followed by a second synthetic item in another.
        pendingEmpty.span.end = line.index + end + (line[0].slice(end).match(/^[ \t]*/)?.[0].length ?? 0) + 1;
        pendingEmpty = undefined;
      }
      if (startsList && !content.trim()) {
        const span = { start: line.index, end: line.index + line[0].trimEnd().length };
        emptyItems.push(span);
        pendingEmpty ??= { span, depth: lists.length, frame: lists[lists.length - 1] };
      }
      let listPrefix = "";
      const tail = lists.at(-1);
      if (tail && !indentedCode && !fence && content.trim()) {
        // List frames are immutable: the same tail identifies the same full
        // ancestry. Lazy lines can reuse its string instead of rebuilding it.
        if (lastListPrefix?.tail === tail && lastListPrefix.quoteDepth === quoteDepth && lastListPrefix.heading === headingPrefix) {
          listPrefix = lastListPrefix.value;
        } else {
          let depth = 0;
          for (const list of lists) {
            listPrefix += "> ".repeat(Math.max(0, list.quoteDepth - depth)) + list.marker + " ";
            depth = list.quoteDepth;
          }
          listPrefix += "> ".repeat(Math.max(0, quoteDepth - depth)) + headingPrefix.trimStart();
          lastListPrefix = { tail, quoteDepth, heading: headingPrefix, value: listPrefix };
        }
      }
      prefixes.set(line.index, { source: line[0].slice(0, end), lazyQuote, listPrefix: listPrefix || undefined, paragraphContinuation, literalMarker });
    }
    previous = { content, quoteDepth, listDepth: lists.length, indentedCode, block: block || Boolean(rawHtml) || opaque.at(-1)?.start === line.index };
  }
  if (fence) code.push({ start: fence.start, end: text.length, block: true });
  if (rawHtml) opaque.push({ start: rawHtml.start, end: text.length });
  // Reuse the renderer's definition grammar over the existing block/container
  // view. Definitions cannot interrupt a paragraph, and their labels, URLs
  // and optional multiline titles do not participate in inline code pairing.
  const definition = MARKDOWN_REFERENCE_DEFINITION;
  const foundDefinitions: MarkdownBlocks["opaque"] = [];
  let previousDefinitionEnd = -1;
  for (let first = 0; first < referenceLines.length;) {
    let last = first + 1;
    while (last < referenceLines.length && !referenceLines[last].breakBefore) last += 1;
    let offset = 0;
    const view = referenceLines.slice(first, last).map((line) => {
      const start = offset;
      offset += line.content.length;
      return { ...line, start, sourceStart: line.start };
    });
    const source = view.map((line) => line.content).join("");
    let matchedEnd = 0;
    for (const line of view) {
      if (line.start < matchedEnd || (!line.eligible && line.sourceStart !== previousDefinitionEnd)) continue;
      definition.lastIndex = line.start + line.bodyOffset;
      if (!definition.exec(source)) continue;
      matchedEnd = definition.lastIndex;
      const final = view[markdownSpanIndex(view, matchedEnd) - 1];
      foundDefinitions.push({ start: line.sourceStart, end: final.end });
      previousDefinitionEnd = final.end;
    }
    first = last;
  }
  // Reuse the block classifier with definitions known, so following indented
  // lines are code after a block, rather than lazy paragraph continuations.
  if (foundDefinitions.length) return scanMarkdownBlocks(text, foundDefinitions);
  opaque.sort((left, right) => left.start - right.start);
  return { boundaries: new Set([...boundaries].sort((left, right) => left - right)), prefixes, code, opaque, emptyItems };
}

function scanMarkdownInline(text: string, blockContext: MarkdownBlocks): {
  code: Array<{ start: number; end: number; block?: boolean }>;
  links: MarkdownChunkSpan[];
  atoms: MarkdownChunkSpan[];
  opaque: Array<{ start: number; end: number; image?: boolean; imageStart?: number }>;
} {
  const ranges: Array<{ start: number; end: number; block?: boolean }> = blockContext.code.slice();
  const blockBoundaries = blockContext.boundaries;
  const blocks = [...ranges, ...blockContext.opaque].sort((left, right) => left.start - right.start);
  let blockIndex = 0;
  const ticks = [...text.matchAll(/`+/g)].filter((match) => {
    while (blocks[blockIndex] && blocks[blockIndex].end <= match.index) blockIndex += 1;
    return !blocks[blockIndex] || match.index < blocks[blockIndex].start;
  });
  const next = new Map<number, number>();
  const closing = new Map<number, number>();
  const boundaries = [...blockBoundaries].map((start) => ({ start }));
  let boundaryIndex = boundaries.length - 1;
  for (let index = ticks.length - 1; index >= 0; index -= 1) {
    while (boundaryIndex >= 0 && boundaries[boundaryIndex].start >= ticks[index].index) {
      next.clear();
      boundaryIndex -= 1;
    }
    const length = ticks[index][0].length - Number(markdownEscaped(text, ticks[index].index));
    const end = next.get(length);
    if (end !== undefined) closing.set(index, end);
    // Backslashes are literal inside a code span: a closing run always uses
    // its complete width, even when its first tick follows a backslash.
    next.set(ticks[index][0].length, index);
  }
  // Resolve code and destinations in source order: an earlier code opener
  // owns its contents, but ticks in an already recognized URL cannot open code.
  const syntax = maskMarkdownCode(text, blocks);
  const linksFound: MarkdownChunkSpan[] = [];
  const atoms: MarkdownChunkSpan[] = blockContext.opaque.map((range) => ({ ...range, opening: "", closing: "" }));
  const opaque: Array<{ start: number; end: number; image?: boolean; imageStart?: number }> = blockContext.opaque.slice();
  const parentheses: number[] = [];
  const destinationEnds = new Map<number, number>();
  const parens: Array<{ start: number }> = [];
  const spaces: Array<{ start: number }> = [];
  const angles: Array<{ start: number }> = [];
  const autolinkEnds = new Map<number, number>();
  let autolinkOpen: number | undefined;
  const htmlEnds: Record<"tag" | "comment" | "instruction" | "cdata", Array<{ start: number }>> = {
    tag: [], comment: [], instruction: [], cdata: [],
  };
  // Index destination syntax once, including oversized links. Support limits
  // do not relax syntax ownership or atomic chunk protection.
  for (const match of text.matchAll(/\\[\s\S]|[()<>\s]/g)) {
    const char = match[0];
    if (char.endsWith(">")) {
      const end = match.index + char.length;
      htmlEnds.tag.push({ start: end - 1 });
      if (text.endsWith("-->", end)) htmlEnds.comment.push({ start: end - 1 });
      if (text.endsWith("?>", end)) htmlEnds.instruction.push({ start: end - 1 });
      if (text.endsWith("]]>", end)) htmlEnds.cdata.push({ start: end - 1 });
    }
    // Autolink delimiters are literal even after a backslash. Reuse this
    // indexing pass; only the nearest '<' can precede a valid closing '>'.
    if (char.endsWith("<")) autolinkOpen = match.index + char.length - 1;
    else if (char.endsWith(">") && autolinkOpen !== undefined) {
      autolinkEnds.set(autolinkOpen, match.index + char.length - 1);
      autolinkOpen = undefined;
    }
    if (char.length !== 1) continue;
    if (char === "(" || char === ")") parens.push({ start: match.index });
    if (char === "(") parentheses.push(match.index);
    else if (char === ")") {
      const start = parentheses.pop();
      if (start !== undefined) destinationEnds.set(start, match.index);
    } else if (char === "<" || char === ">") angles.push({ start: match.index });
    else spaces.push({ start: match.index });
  }
  blockIndex = 0;
  let tickIndex = 0;
  const labelOpeners: number[] = [];
  let activeLinkStart = 0;
  let htmlBlock: { start: number; end: number; text: string } | undefined;
  const linkTail = /^(?:[ \t\r\n]+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?[ \t\r\n]*\)/;
  // Reuse the existing Markdown renderer's inline-tag grammar. This only
  // assigns syntax ownership; it does not enable HTML rendering or support.
  const html = MARKDOWN_HTML_TOKEN;
  for (let index = 0; index < syntax.length; index += 1) {
    while (blocks[blockIndex] && blocks[blockIndex].end <= index) blockIndex += 1;
    if (blocks[blockIndex] && blocks[blockIndex].start <= index) {
      index = blocks[blockIndex].end - 1;
      continue;
    }
    while (tickIndex < ticks.length && ticks[tickIndex].index < index) tickIndex += 1;
    if (ticks[tickIndex]?.index === index) {
      const tick = ticks[tickIndex];
      const start = index + Number(markdownEscaped(text, index));
      const end = closing.get(tickIndex);
      if (start < index + tick[0].length && end !== undefined &&
        !/\n[ \t]*\n/.test(text.slice(index, ticks[end].index)) &&
        (!blocks[blockIndex] || blocks[blockIndex].start >= ticks[end].index)) {
        ranges.push({ start, end: ticks[end].index + ticks[end][0].length });
        index = ticks[end].index + ticks[end][0].length - 1;
        continue;
      }
    }
    const char = syntax[index];
    const autolinkEnd = char === "<" ? autolinkEnds.get(index) : undefined;
    if (autolinkEnd !== undefined) {
      const address = text.slice(index + 1, autolinkEnd);
      let uri = /^[a-z][a-z\d+.-]{1,31}:/i.test(address);
      if (uri) for (const char of address) {
        if (char <= " ") { uri = false; break; }
      }
      const email = /^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i.test(address);
      if (uri || email) {
        opaque.push({ start: index, end: autolinkEnd + 1 });
        atoms.push({ start: index, end: autolinkEnd + 1, opening: "", closing: "" });
        activeLinkStart = index;
        index = autolinkEnd;
        continue;
      }
    }
    if (char === "<") {
      if (!htmlBlock || index >= htmlBlock.end) {
        const end = boundaries[markdownSpanIndex(boundaries, index)]?.start ?? text.length;
        htmlBlock = { start: index, end, text: text.slice(index, end) };
      }
      // Unclosed comments/PI/CDATA must not rescan the remaining reply for
      // every '<'. Their possible terminators were indexed in the same pass.
      const ends = text.startsWith("<!--", index) && !text.startsWith("<!-->", index) && !text.startsWith("<!--->", index)
        ? htmlEnds.comment : text.startsWith("<?", index) ? htmlEnds.instruction
          : text.startsWith("<![CDATA[", index) ? htmlEnds.cdata : htmlEnds.tag;
      const closer = ends[markdownSpanIndex(ends, index)]?.start;
      if (closer === undefined || closer >= htmlBlock.end) continue;
      html.lastIndex = index - htmlBlock.start;
      const tag = html.exec(htmlBlock.text);
      if (tag) {
        const end = index + tag[0].length;
        opaque.push({ start: index, end });
        atoms.push({ start: index, end, opening: "", closing: "" });
        index = end - 1;
        continue;
      }
    }
    if (char === "\\" && syntax[index + 1] !== "\n" && syntax[index + 1] !== "\r") {
      if (syntax[index + 1] !== "`") index += 1;
      continue;
    }
    if (char === "\n" && blockBoundaries.has(index)) labelOpeners.length = 0;
    if (char === "[") labelOpeners.push(index);
    if (char !== "]") continue;
    const start = labelOpeners.pop();
    const image = start !== undefined && text[start - 1] === "!" && !markdownEscaped(text, start - 1);
    if (start === undefined || (!image && start < activeLinkStart) || syntax[index + 1] !== "(") continue;
    const padding = text.slice(index + 2).match(/^[ \t\r\n]*/)?.[0] ?? "";
    if (/\r?\n[ \t]*\r?\n/.test(padding)) continue;
    const destinationAt = index + 2 + padding.length;
    const titleOnly = padding.length > 0 && /^["'(]/.test(text[destinationAt] ?? "") &&
      linkTail.test(text.slice(index + 2));
    const angled = syntax[destinationAt] === "<";
    const destinationStart = titleOnly ? index + 2 : destinationAt + (angled ? 1 : 0);
    const space = spaces[markdownSpanIndex(spaces, destinationStart)]?.start ?? text.length;
    let end = titleOnly ? destinationStart : angled ? angles[markdownSpanIndex(angles, destinationStart)]?.start : undefined;
    if (!angled && !titleOnly) {
      let cursor = markdownSpanIndex(parens, destinationStart);
      for (;;) {
        const at = parens[cursor]?.start ?? text.length;
        if (at >= space) { end = space < text.length ? space : undefined; break; }
        if (text[at] === ")") { end = at; break; }
        const pair = destinationEnds.get(at);
        if (pair === undefined || pair >= space) break;
        cursor = markdownSpanIndex(parens, pair, true);
      }
    }
    if (end === undefined || (angled && text[end] !== ">") || space < end) continue;
    const afterDestination = end + Number(angled);
    // Titles are opaque, including parentheses inside quoted titles. Resolve
    // them after the URL so title punctuation cannot change its boundary.
    const tail = text.slice(afterDestination).match(linkTail);
    if (!tail || /\r?\n[ \t]*\r?\n/.test(tail[0])) continue;
    const linkEnd = afterDestination + tail[0].length;
    opaque.push({ start: index + 1, end: linkEnd, image, imageStart: image ? start - 1 : undefined });
    const atom = { start: start - Number(image), end: linkEnd, opening: "", closing: "" };
    atoms.push(atom);
    if (!image && index - start > 1 && index - start <= 513 && end - destinationStart <= 2048 &&
      /^https?:\/\//i.test(text.slice(destinationStart, end))) linksFound.push(atom);
    // Deactivate earlier link labels without discarding image descriptions,
    // which may contain links. A position threshold avoids rescanning ancestors.
    if (!image) activeLinkStart = index;
    index = linkEnd - 1;
  }

  return { code: ranges.sort((left, right) => left.start - right.start), links: linksFound, atoms, opaque: opaque.sort((left, right) => left.start - right.start) };
}

function maskMarkdownCode(text: string, ranges: Array<{ start: number; end: number }>): string {
  const chars = text.split("");
  for (const range of ranges) {
    for (let index = range.start; index < range.end; index += 1) {
      if (chars[index] !== "\n") chars[index] = " ";
    }
  }
  return chars.join("");
}

function escapeMarkdownImages(text: string, analysis: ReturnType<typeof analyzeMarkdown>): { text: string; analysis: ReturnType<typeof analyzeMarkdown>; literalFallback: boolean } {
  const { code, opaque } = analysis;
  const insertions: Array<{ start: number }> = [];
  let codeIndex = 0;
  let opaqueIndex = 0;
  const escaped = text.replace(/!\[/g, (opener, index: number) => {
    while (code[codeIndex] && code[codeIndex].end <= index) codeIndex += 1;
    while (opaque[opaqueIndex] && opaque[opaqueIndex].end <= index) opaqueIndex += 1;
    if (markdownEscaped(text, index) || (code[codeIndex] && code[codeIndex].start <= index) ||
      (opaque[opaqueIndex] && !opaque[opaqueIndex].image && opaque[opaqueIndex].start <= index)) return opener;
    insertions.push({ start: index + 1 });
    return "!\\[";
  });
  if (!insertions.length) return { text, analysis, literalFallback: false };
  const remap = <T extends { start: number; end: number }>(span: T): T => ({ ...span,
    start: span.start + markdownSpanIndex(insertions, span.start, true),
    end: span.end + markdownSpanIndex(insertions, span.end),
  });
  // Reuse the one escaped-text analysis for both chunking and URL preservation.
  // A new formatting span may close outside the old image destination.
  const reparsed = analyzeMarkdown(escaped, undefined, analysis.links.map(remap));
  const images = mergeMarkdownSpans(opaque.filter((range) => range.image)
    .map((range) => remap({ start: range.imageStart!, end: range.end })));
  const spanKey = (span: { start: number; end: number; opening?: string }) =>
    `${span.start}:${span.end}:${span.opening ?? "code"}`;
  // Links in an image label were not live links before the image was escaped.
  // Keep code/emphasis controls, but do not count image-owned opaque syntax
  // as an already-visible construct. Merged ranges keep lookup logarithmic.
  const original = new Set([...analysis.code.map(remap), ...analysis.formatting.map(remap),
    ...opaque.map(remap).filter((span) => !markdownSpanAt(images, span.start, true))].map(spanKey));
  const literalFallback = [...reparsed.code, ...reparsed.formatting, ...reparsed.opaque].some((span) => {
    const image = images[markdownSpanIndex(images, span.end) - 1];
    return image && image.end > span.start && !original.has(spanKey(span));
  });
  return { text: escaped, analysis: reparsed, literalFallback };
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
