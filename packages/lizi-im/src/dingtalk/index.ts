import fs from "node:fs";
import { once } from "node:events";
import path from "node:path";

import {
  DWClient,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";

import { socketClosed, TransportDrain, type DrainableClient } from "../createIM.js";
import { BaseIM } from "../BaseIM.js";
import { ConnectionRetry } from "../connectionRetry.js";
import { sendTextChunks } from "../sendTextChunks.js";
import { splitMarkdownForCards } from "../feishu/cardSplit.js";
import type { ChannelIM, ImFinalOutput, RichChannelIM } from "../channelIM.js";
import {
  audioVideoMimeOf,
  classifyInboundAttachment,
  type InboundKind,
} from "../inboundKind.js";
import type {
  IMAttachment,
  IMCardActionEvent,
  IMHost,
  IMMessageEvent,
  IMStatus,
  IMUnsupportedEntry,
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
  type DingTalkInboundFile,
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
type DingTalkInboundKind = "image" | "av" | "file";
type DingTalkFileResolution = {
  attachment: IMAttachment | null;
  unsupported?: IMUnsupportedEntry;
};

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
  private readonly drain = new TransportDrain();
  private readonly laneQueues = new Map<string, Promise<void>>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly pendingReplies = new Map<string, PendingReply>();

  private status: IMStatus = { kind: "idle" };
  private client: DingTalkStreamClient | null = null;
  private connectionOwnership?: { appKey: string; lease: DingTalkLease };
  private releaseLeaseListener?: () => void;
  private api: DingTalkApiClient | null = null;
  private appKey = "";
  private ownerUserId = "";
  private connectionVersion = 0;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * 本条连接的在途下载取消信号：连接被替换或断开时中止，避免旧连接的文件
   * 还在后台把最多 30MiB 读完才被版本号判定丢弃。
   */
  private connectionAbort: AbortController | null = null;
  private readonly connectionRetry = new ConnectionRetry();

  constructor(
    host: IMHost,
    private readonly options: DingTalkIMOptions = {},
  ) {
    super("dingtalk", host);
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
    this.abortInboundDownloads();
    this.stopStatusMonitor();
    if (this.client) this.drain.retire(this.client);
    this.client = null;
    this.api?.close();
    this.api = null;
    this.targetByUserId.clear();
    this.laneQueues.clear();
    this.seenMessageIds.clear();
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
    if (!this.host.secrets.write(this.key(OWNER_USER_ID_SECRET), next))
      return false;
    this.ownerUserId = next;
    return true;
  }

  saveCredentials(credentials: {
    appKey: string;
    appSecret: string;
  }): Promise<DingTalkPublicState> {
    const appKey = credentials.appKey.trim();
    const appSecret = credentials.appSecret.trim();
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
      ownerUserId:
        this.host.secrets.read(this.key(OWNER_USER_ID_SECRET))?.trim() || null,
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

  sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: Parameters<DingTalkIM["sendText"]>[2],
  ): Promise<{ messageId: string }> {
    return this.sendText(userId, markdown, opts);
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
    const chunks = output.terminal === "done" && hasSupportedMarkdown(text)
      ? chunkMarkdownText(text) : null;
    if (chunks) {
      for (const chunk of chunks) await api.sendMarkdown(target, chunk);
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
      resolve: (value) => {
        if (shared) shared.decide(value);
        else resolveReply(value);
      },
      reject: rejectReply,
      timer,
    };
    this.pendingReplies.set(userId, pending as PendingReply);
    if (shared)
      void shared.result.then((value) => {
        if (this.pendingReplies.get(userId) === pending)
          this.pendingReplies.delete(userId);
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
    await this.stopConnection(retrying ? "retry" : "replace");
    if (this.drain.strict || confirmClosed) await this.drain.waitForPrevious();
    this.drain.assertActive();
    if (version !== this.connectionVersion || !this.accountCurrent(accountToken)) throw new Error("DINGTALK_CONNECTION_REPLACED");
    confirmClosed?.();
    // 重连沿用同一条连接代次：入站下载的作用域由这条连接级信号控制，
    // 同代重连不中止它，在途下载继续跑完；只有换连接才另起一个取消信号。
    if (!retrying) this.connectionAbort = new AbortController();
    let rejectRevocation: ((reason: unknown) => void) | undefined;
    let didRevoke = false;
    const revoke = () => {
      if (version !== this.connectionVersion || didRevoke) return;
      didRevoke = true;
      void this.stopConnection("revoke");
      this.setStatus({ kind: "idle" });
      rejectRevocation?.(lease?.signal.reason);
    };
    lease?.signal.addEventListener("abort", revoke, { once: true });
    this.releaseLeaseListener = () => lease?.signal.removeEventListener("abort", revoke);
    try {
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
      // 入站下载的作用域由连接级信号收口：换代或断开时中止，同代重连时保留。
      this.connectionAbort?.signal,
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
      // 在同步回调里绑定本条消息的 API：同一 lane 的后续 envelope 排队期间可能
      // 跨过同代重连（this.api 短暂为 null），下载仍应使用消息被接受时的旧 API。
      const api = this.api;
      if (!api) return;
      void this.drain.track(this.acceptDownstream(message, version, accountToken, api));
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

  /** 账号边界关闭时立即释放在途下载，不等串行生命周期排到 dispose。 */
  abortInboundDownloads(): void {
    this.abortConnectionDownloads();
    this.api?.abortActiveMediaRequests();
    // 边界后在途产物一律视为换代：keepIfCurrent 依此回滚暂存与回调。
    this.connectionVersion += 1;
  }

  private async stopConnection(mode: "replace" | "retry" | "revoke" = "replace"): Promise<void> {
    this.releaseLeaseListener?.();
    this.releaseLeaseListener = undefined;
    this.connectionOwnership = undefined;
    if (mode !== "retry") {
      this.connectionRetry.reset();
      // 代次已换：旧连接的在途下载没有接收方了，立刻中止，别把字节读完。
      this.abortConnectionDownloads();
    }
    if (mode === "replace") this.connectionVersion += 1;
    this.stopStatusMonitor();
    const client = this.client;
    this.client = null;
    const api = this.api;
    this.api = null;
    if (client) this.drain.retire(client);
    if (mode !== "retry") {
      // 换代：旧客户端连同在途下载一起收掉（连接级信号已经中止过作用域）。
      api?.close();
    }
    // 同代重连：旧 API 不 close，留给已接受消息的下载跑完。入站作用域由连接级
    // 信号控制，同代重连不中止这个信号，所以在途链仍然有效；排队中的 envelope
    // 已在同步回调里绑定旧 API，随各自下载链结束后一起回收。
    if (mode !== "retry") {
      this.targetByUserId.clear();
      this.laneQueues.clear();
      this.seenMessageIds.clear();
      this.rejectPendingReplies("DINGTALK_CONNECTION_REPLACED");
    }
  }

  /** 中止本连接的在途下载；下次建连会另起一个信号。 */
  private abortConnectionDownloads(): void {
    this.connectionAbort?.abort();
    this.connectionAbort = null;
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
    api: DingTalkApiClient,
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
          this.processEnvelope(userId, envelope, connectionVersion, api),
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
    api: DingTalkApiClient,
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
      if (!this.canStoreImage()) {
        unsupported.push({
          type: "picture",
          label: "图片（当前环境不支持保存）",
        });
        continue;
      }
      const attachment = await this.resolveImage(
        downloadCode,
        connectionVersion,
        api,
      ).catch((error) => {
        // 连接已换：下载是被主动中止的，不是下载失败，不必报警。
        if (connectionVersion === this.connectionVersion) {
          this.log.warn(
            `dingtalk image download failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return null;
      });
      if (attachment) attachments.push(attachment);
      else unsupported.push({ type: "picture", label: "图片（下载失败）" });
    }
    for (const file of content.files) {
      const resolution = await this.resolveFile(
        file,
        connectionVersion,
        api,
      ).catch((error) => {
        if (connectionVersion === this.connectionVersion) {
          this.log.warn(
            `dingtalk file download failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return {
          attachment: null,
          unsupported: {
            type: file.kind === "video" ? "video" : "file",
            label: `${file.fileName}（下载失败）`,
          },
        } satisfies DingTalkFileResolution;
      });
      if (resolution.attachment) attachments.push(resolution.attachment);
      else if (resolution.unsupported) unsupported.push(resolution.unsupported);
    }
    if (connectionVersion !== this.connectionVersion) return;

    const event: IMMessageEvent = {
      channelName: "dingtalk",
      interactionSource: {
        chatName:
          typeof envelope.raw.conversationTitle === "string"
            ? envelope.raw.conversationTitle
            : envelope.conversationId,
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
      }
    }
  }

  private async resolveImage(
    downloadCode: string,
    connectionVersion: number,
    api: DingTalkApiClient,
  ) {
    if (connectionVersion !== this.connectionVersion) return null;
    const media = this.host.media;
    if (!media?.cacheImage) return null;
    const cacheImage = media.cacheImage;
    const signal = this.connectionAbort?.signal;
    const cached = await media.getCachedImage("dingtalk", downloadCode, {
      // 命中也按 staging 复用: 只查不 pin, blob 保持可回收, 由消息落库时
      // pin 成用户附件。若在这里就 pin, 这条投递随后被丢弃(换代／去重／账号
      // 门)时仓里会留下没有 session owner 的孤儿 blob, 回收器永远清不掉。
      staging: true,
      shouldReuse: () => connectionVersion === this.connectionVersion,
    });
    if (connectionVersion !== this.connectionVersion) return null;
    if (cached) {
      return imageAttachment(cached.absPath, cached.url, cached.mimeType);
    }
    const mediaFetcher = media.fetchRemoteImage
      ? (url: string, maxBytes: number) =>
          media.fetchRemoteImage!(url, maxBytes, { signal })
      : undefined;
    const downloaded = await api.downloadImage(
      downloadCode,
      mediaFetcher,
    );
    if (connectionVersion !== this.connectionVersion) return null;
    const written = await cacheImage({
      integration: "dingtalk",
      token: downloadCode,
      buffer: downloaded.buffer,
      mimeType: downloaded.mimeType,
      staging: true,
    });
    const stored = await this.keepIfCurrent(connectionVersion, written);
    if (!stored) return null;
    return imageAttachment(
      stored.absPath,
      stored.url,
      stored.mimeType ?? downloaded.mimeType,
    );
  }

  private canStoreInbound(kind: DingTalkInboundKind): boolean {
    if (kind === "image") return Boolean(this.host.media);
    if (kind === "av") return Boolean(this.host.media?.cacheMedia);
    return Boolean(this.host.files);
  }

  private canStoreImage(): boolean {
    return Boolean(this.host.media?.cacheImage);
  }

  private hasAnyInboundStore(): boolean {
    return Boolean(this.host.media || this.host.files);
  }

  private unsupportedFile(
    file: DingTalkInboundFile,
    kind: DingTalkInboundKind,
  ): IMUnsupportedEntry {
    return {
      type: kind === "av" ? (file.kind === "video" ? "video" : "media") : kind,
      label: `${file.fileName}（当前环境不支持保存）`,
    };
  }

  /** 写入后连接已换代时回滚 host 侧产物, 不把无主附件留给缓存/暂存。 */
  private async keepIfCurrent<T extends { discard?: () => Promise<void> }>(
    connectionVersion: number,
    written: T,
  ): Promise<T | null> {
    if (connectionVersion === this.connectionVersion) return written;
    await written.discard?.().catch((error) => {
      this.log.warn(
        `dingtalk stale attachment discard failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return null;
  }

  /**
   * 私聊里的文件 / 视频: 去处只由共用判据决定 —— 图片进媒体总仓, 音视频进媒体
   * 总仓(总仓拒收则如实标不支持), 其余文件交 host 文件暂存。能从文件名看出
   * 明确没有受控去处时不下载; 无扩展名的 file 消息下载后再按返回类型确认。
   */
  private async resolveFile(
    file: DingTalkInboundFile,
    connectionVersion: number,
    api: DingTalkApiClient,
  ): Promise<DingTalkFileResolution> {
    if (connectionVersion !== this.connectionVersion)
      return { attachment: null };
    const planned =
      file.kind === "video"
        ? ({ kind: "av", mimeType: "video/mp4" } satisfies InboundKind)
        : classifyInboundAttachment(undefined, file.fileName);
    const ambiguousFile =
      file.kind === "file" &&
      planned.kind === "file" &&
      !path.extname(file.fileName) &&
      this.hasAnyInboundStore();
    if (!this.canStoreInbound(planned.kind) && !ambiguousFile) {
      return {
        attachment: null,
        unsupported: this.unsupportedFile(file, planned.kind),
      };
    }

    const media = this.host.media;
    const signal = this.connectionAbort?.signal;
    const mediaFetcher = media?.fetchRemoteImage
      ? (url: string, maxBytes: number) =>
          media.fetchRemoteImage!(url, maxBytes, {
            includeNonImageMime: true,
            signal,
          })
      : undefined;
    const downloaded = await api.downloadFile(
      file.downloadCode,
      mediaFetcher,
    );
    if (connectionVersion !== this.connectionVersion)
      return { attachment: null };
    const classified: InboundKind =
      file.kind === "video"
        ? {
            kind: "av" as const,
            mimeType:
              audioVideoMimeOf(downloaded.mimeType, file.fileName) ??
              "video/mp4",
          }
        : classifyInboundAttachment(downloaded.mimeType, file.fileName);
    if (
      classified.mimeType === "application/octet-stream" &&
      file.kind !== "video"
    ) {
      const plannedMime = classifyInboundAttachment(undefined, file.fileName);
      if (plannedMime.kind === classified.kind) {
        classified.mimeType = plannedMime.mimeType;
      }
    }
    if (!this.canStoreInbound(classified.kind)) {
      return {
        attachment: null,
        unsupported: this.unsupportedFile(file, classified.kind),
      };
    }

    try {
      if (classified.kind === "image") {
        if (!media) {
          return {
            attachment: null,
            unsupported: this.unsupportedFile(file, classified.kind),
          };
        }
        const written = await media.cacheImage({
          integration: "dingtalk",
          token: file.downloadCode,
          buffer: downloaded.buffer,
          mimeType: classified.mimeType,
          staging: true,
        });
        const stored = await this.keepIfCurrent(connectionVersion, written);
        if (!stored) return { attachment: null };
        return {
          attachment: {
            kind: "image",
            absPath: stored.absPath,
            originalName: file.fileName,
            mimeType: stored.mimeType ?? classified.mimeType,
            url: stored.url,
          },
        };
      }
      if (classified.kind === "av") {
        const cacheMedia = media?.cacheMedia;
        if (!cacheMedia) {
          return {
            attachment: null,
            unsupported: this.unsupportedFile(file, classified.kind),
          };
        }
        const written = await cacheMedia({
          integration: "dingtalk",
          token: file.downloadCode,
          buffer: downloaded.buffer,
          mimeType: classified.mimeType,
        });
        const stored = await this.keepIfCurrent(connectionVersion, written);
        if (!stored) return { attachment: null };
        return {
          attachment: {
            kind: "file",
            absPath: stored.absPath,
            originalName: file.fileName,
            mimeType: stored.mimeType,
            url: stored.url,
          },
        };
      }
      const files = this.host.files;
      if (!files) {
        return {
          attachment: null,
          unsupported: this.unsupportedFile(file, classified.kind),
        };
      }
      const written = await files.stage({
        integration: "dingtalk",
        buffer: downloaded.buffer,
        fileName: file.fileName,
      });
      const stored = await this.keepIfCurrent(connectionVersion, written);
      if (!stored) return { attachment: null };
      return {
        attachment: {
          kind: "file",
          absPath: stored.absPath,
          originalName: file.fileName,
          mimeType: classified.mimeType,
        },
      };
    } catch (error) {
      this.log.warn(
        `dingtalk file store failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        attachment: null,
        unsupported: {
          type:
            classified.kind === "av"
              ? file.kind === "video"
                ? "video"
                : "media"
              : classified.kind,
          label:
            classified.kind === "file"
              ? `${file.fileName}（暂存失败）`
              : `${file.fileName}（不支持的格式）`,
        },
      };
    }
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
    const value = pending.parse(text);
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
    const appKey =
      this.host.secrets.read(this.key(APP_KEY_SECRET))?.trim() ?? "";
    const appSecret =
      this.host.secrets.read(this.key(APP_SECRET_SECRET))?.trim() ?? "";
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
