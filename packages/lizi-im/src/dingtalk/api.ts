const ACCESS_TOKEN_URL = "https://api.dingtalk.com/v1.0/oauth2/accessToken";
const OAPI_ACCESS_TOKEN_URL = "https://oapi.dingtalk.com/gettoken";
const OAPI_MEDIA_UPLOAD_URL = "https://oapi.dingtalk.com/media/upload";
const DOWNLOAD_URL =
  "https://api.dingtalk.com/v1.0/robot/messageFiles/download";
const DIRECT_SEND_URL =
  "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
const GROUP_SEND_URL = "https://api.dingtalk.com/v1.0/robot/groupMessages/send";
export const MAX_DINGTALK_IMAGE_BYTES = 20 * 1024 * 1024;
/** 文件 / 视频的字节上限: 与飞书入站文件的 30MB 上限一致。 */
export const MAX_DINGTALK_FILE_BYTES = 30 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS = 3;
const HTTP_TIMEOUT_MS = 30_000;

export type DingTalkFetch = typeof fetch;

export type DingTalkMediaFetcher = (
  url: string,
  maxBytes: number,
) => Promise<{ buffer: Uint8Array; mimeType?: string }>;

interface AccessTokenCache {
  value: string;
  expiresAt: number;
}

export interface DingTalkOutboundTarget {
  kind: "direct" | "group";
  id: string;
  sessionWebhook: string | null;
  sessionWebhookExpiresAt: number | null;
}

function markdownTitle(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) continue;
    const preview = trimmed
      .replace(/^(?:#{1,6}|>|[-+*]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/^(\*\*|__|`)(.+)\1$/, "$2")
      .trim();
    if (!preview || /^[-*_#\s]+$/.test(preview)) continue;
    const chars = Array.from(preview);
    return chars.length > 64 ? chars.slice(0, 63).join("") + "…" : preview;
  }
  return "Cindy";
}

/**
 * 一次入站下载的作用域。
 *
 * 入站下载是多阶段的：取令牌 → 取签名下载地址 → 取字节。账号边界的中止是
 * 一次性的扫描，只能停掉「当下在途」的请求 —— 被中止的下载在令牌刷新返回后
 * 仍会往下走，那些后续请求诞生在扫描之后，扫不到它们，于是换号最多还要再等
 * 两段 30s 超时。作用域把整条链收在一起：作用域一中止，链上后续每个阶段
 * 都立刻失败，不再排新的超时。
 */
interface InboundMediaScope {
  readonly controller: AbortController;
  aborted: boolean;
  /** 连接级信号上的中止回调：作用域结束时一并摘掉。 */
  onInboundAbort?: () => void;
}

export class DingTalkApiClient {
  private accessToken: AccessTokenCache | null = null;
  private oapiAccessToken: AccessTokenCache | null = null;
  private readonly activeRequests = new Set<AbortController>();
  private readonly activeMediaScopes = new Set<InboundMediaScope>();
  /** 入站下载作用域是否已关闭：关闭后不再受理新的入站下载。 */
  private mediaScopeClosed = false;
  private closed = false;

  constructor(
    private readonly appKey: string,
    private readonly appSecret: string,
    private readonly fetcher: DingTalkFetch = fetch,
    /**
     * 连接级中止信号：连接换代或断开时，在途入站下载整条链一起停。
     *
     * 作用域由这个信号驱动，而不是由 `close()` 驱动：同代重连会换掉 API
     * 客户端但不换连接代次，此时在途下载应当继续跑完（见 DingTalkIM.connect）。
     */
    private readonly inboundAbort?: AbortSignal,
  ) {}

  clearAccessToken(): void {
    this.accessToken = null;
    this.oapiAccessToken = null;
  }

  abortActiveRequests(): void {
    for (const controller of this.activeRequests) controller.abort();
    this.activeRequests.clear();
  }

  /**
   * 账号边界中止入站下载。
   *
   * 中止的是「整条下载链」而不是单个请求：作用域被标记为中止后，链上后续
   * 的每个阶段（令牌刷新、签名 URL、字节下载）都直接失败，不会再排新的
   * 30s 超时。作用域之外的出站请求不受影响。
   */
  abortActiveMediaRequests(): void {
    for (const scope of this.activeMediaScopes) {
      scope.aborted = true;
      scope.controller.abort();
    }
    this.activeMediaScopes.clear();
    // 作用域关闭后不再受理新的入站下载：中止之后才到的附件不该再排一次
    // 令牌刷新与签名 URL 请求（那正是换号要多等两段超时的原因）。
    this.mediaScopeClosed = true;
  }

  close(): void {
    this.closed = true;
    this.accessToken = null;
    this.oapiAccessToken = null;
    this.abortActiveMediaRequests();
    this.abortActiveRequests();
  }

  async validateCredentials(): Promise<void> {
    await this.getAccessToken();
  }

  async sendText(target: DingTalkOutboundTarget, text: string, assertCurrent?: () => void): Promise<void> {
    await this.sendReply(
      target,
      { msgtype: "text", text: { content: text } },
      "sampleText",
      { content: text },
      assertCurrent,
    );
  }

  async sendMarkdown(target: DingTalkOutboundTarget, text: string): Promise<void> {
    const markdown = { title: markdownTitle(text), text };
    await this.sendReply(
      target,
      { msgtype: "markdown", markdown },
      "sampleMarkdown",
      markdown,
    );
  }

  private async sendReply(
    target: DingTalkOutboundTarget,
    webhookBody: Record<string, unknown>,
    msgKey: "sampleText" | "sampleMarkdown",
    params: { content: string } | { title: string; text: string },
    assertCurrent?: () => void,
  ): Promise<void> {
    if (target.sessionWebhook && this.isWebhookUsable(target)) {
      assertCurrent?.();
      try {
        await this.postJson(target.sessionWebhook, webhookBody);
        return;
      } catch {
      }
    }

    assertCurrent?.();
    const token = await this.getAccessToken();
    assertCurrent?.();
    const recipient = target.kind === "group"
      ? { openConversationId: target.id }
      : { userIds: [target.id] };
    await this.postJson(
      target.kind === "group" ? GROUP_SEND_URL : DIRECT_SEND_URL,
      {
        robotCode: this.appKey,
        ...recipient,
        msgKey,
        msgParam: JSON.stringify(params),
      },
      token,
    );
  }

  async sendImage(
    target: DingTalkOutboundTarget,
    bytes: Uint8Array,
    filename?: string,
  ): Promise<void> {
    const mediaId = await this.uploadImage(bytes, filename);
    await this.sendUploadedImage(target, mediaId);
  }

  async uploadImage(bytes: Uint8Array, filename?: string): Promise<string> {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_DINGTALK_IMAGE_BYTES) {
      throw new Error("dingtalk outbound image has an invalid size");
    }
    const mimeType = detectImageMime(bytes);
    if (!mimeType) throw new Error("dingtalk outbound media is not an image");
    return this.uploadImageBytes(
      bytes,
      mimeType,
      filename || `image.${extensionForMime(mimeType)}`,
    );
  }

  async sendUploadedImage(
    target: DingTalkOutboundTarget,
    mediaId: string,
  ): Promise<void> {
    const token = await this.getAccessToken();
    const body =
      target.kind === "group"
        ? {
            robotCode: this.appKey,
            openConversationId: target.id,
            msgKey: "sampleImageMsg",
            msgParam: JSON.stringify({ photoURL: `@${mediaId}` }),
          }
        : {
            robotCode: this.appKey,
            userIds: [target.id],
            msgKey: "sampleImageMsg",
            msgParam: JSON.stringify({ photoURL: `@${mediaId}` }),
          };
    await this.postJson(
      target.kind === "group" ? GROUP_SEND_URL : DIRECT_SEND_URL,
      body,
      token,
    );
  }

  async downloadImage(
    downloadCode: string,
    guardedMediaFetcher?: DingTalkMediaFetcher,
  ): Promise<{ buffer: Uint8Array; mimeType: string }> {
    const scope = this.beginMediaScope();
    try {
      // 令牌刷新是下载链的第一段：账号换代时它也必须立刻停，
      // 否则换号要等满这段 30s 超时（见 getAccessToken 的 scope）。
      const token = await this.getAccessToken(scope);
      const response = await this.postJson(
        DOWNLOAD_URL,
        { downloadCode, robotCode: this.appKey },
        token,
        // 取签名下载地址是入站下载的一环：账号换代时要能立刻中止，
        // 且 body 读也必须有截止时间（见 fetchGuarded）。
        { scope },
      );
      const downloadUrl = stringField(response, "downloadUrl");
      if (!downloadUrl)
        throw new Error("dingtalk media response missing downloadUrl");
      const normalizedDownloadUrl = normalizeMediaDownloadUrl(downloadUrl);
      if (guardedMediaFetcher) {
        let downloaded: Awaited<ReturnType<DingTalkMediaFetcher>>;
        try {
          downloaded = await guardedMediaFetcher(
            normalizedDownloadUrl,
            MAX_DINGTALK_IMAGE_BYTES,
          );
        } catch {
          throw new Error("dingtalk guarded media download failed");
        }
        return validateDownloadedImage(downloaded.buffer);
      }
      const downloaded = await this.fetchTrustedMedia(
        normalizedDownloadUrl,
        MAX_DINGTALK_IMAGE_BYTES,
        "dingtalk media",
        scope,
      );
      return validateDownloadedImage(downloaded.buffer);
    } finally {
      this.endMediaScope(scope);
    }
  }

  /**
   * 文件 / 视频的下载: 与图片同一个平台接口, 但不按图片校验(文件可能是 Excel、
   * PDF 或视频), 字节上限也比图片宽。返回的 MIME 以平台给的响应头为准, 判别
   * 由调用方按文件名与 MIME 一起做。
   */
  async downloadFile(
    downloadCode: string,
    guardedMediaFetcher?: DingTalkMediaFetcher,
  ): Promise<{ buffer: Uint8Array; mimeType: string }> {
    const scope = this.beginMediaScope();
    try {
      const token = await this.getAccessToken(scope);
      const response = await this.postJson(
        DOWNLOAD_URL,
        { downloadCode, robotCode: this.appKey },
        token,
        { scope },
      );
      const downloadUrl = stringField(response, "downloadUrl");
      if (!downloadUrl)
        throw new Error("dingtalk file response missing downloadUrl");
      const normalizedDownloadUrl = normalizeMediaDownloadUrl(downloadUrl);
      if (guardedMediaFetcher) {
        let downloaded: Awaited<ReturnType<DingTalkMediaFetcher>>;
        try {
          downloaded = await guardedMediaFetcher(
            normalizedDownloadUrl,
            MAX_DINGTALK_FILE_BYTES,
          );
        } catch {
          // Signed media URLs may contain temporary credentials in their query.
          // Do not propagate host errors that could echo the full URL into logs.
          throw new Error("dingtalk guarded file download failed");
        }
        return {
          buffer: downloaded.buffer,
          mimeType: downloaded.mimeType ?? "application/octet-stream",
        };
      }
      return this.fetchTrustedMedia(
        normalizedDownloadUrl,
        MAX_DINGTALK_FILE_BYTES,
        "dingtalk file",
        scope,
      );
    } finally {
      this.endMediaScope(scope);
    }
  }

  private async fetchTrustedMedia(
    downloadUrl: string,
    maxBytes: number,
    description: string,
    scope: InboundMediaScope,
  ): Promise<{ buffer: Uint8Array; mimeType: string }> {
    if (this.closed) throw new Error("dingtalk API client is closed");
    if (scope.aborted)
      throw new Error("dingtalk inbound media scope is closed");
    const controller = new AbortController();
    const onScopeAbort = (): void => controller.abort();
    scope.controller.signal.addEventListener("abort", onScopeAbort, { once: true });
    this.activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      let currentUrl = new URL(downloadUrl);
      for (
        let redirects = 0;
        redirects <= MAX_MEDIA_REDIRECTS;
        redirects += 1
      ) {
        controller.signal.throwIfAborted();
        if (!isAllowedMediaHost(currentUrl)) {
          throw new Error("dingtalk media response returned an untrusted URL");
        }
        const response = await this.fetcher(currentUrl, {
          redirect: "manual",
          signal: controller.signal,
        });
        if (isRedirectResponse(response)) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location)
            throw new Error("dingtalk media redirect is missing a location");
          if (redirects === MAX_MEDIA_REDIRECTS) {
            throw new Error("dingtalk media response has too many redirects");
          }
          currentUrl = new URL(location, currentUrl);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(
            `${description} download failed: HTTP ${response.status}`,
          );
        }
        if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
          await response.body?.cancel();
          throw new Error(`${description} exceeds the size limit`);
        }
        const buffer = await readBodyLimited(
          response,
          maxBytes,
          `${description} exceeds the size limit`,
          controller.signal,
        );
        return {
          buffer,
          mimeType:
            response.headers.get("content-type") ?? "application/octet-stream",
        };
      }
      throw new Error("dingtalk media response has too many redirects");
    } finally {
      clearTimeout(timer);
      this.activeRequests.delete(controller);
      scope.controller.signal.removeEventListener("abort", onScopeAbort);
    }
  }

  private isWebhookUsable(target: DingTalkOutboundTarget): boolean {
    if (!target.sessionWebhook) return false;
    let url: URL;
    try {
      url = new URL(target.sessionWebhook);
    } catch {
      return false;
    }
    if (
      url.protocol !== "https:" ||
      (url.hostname !== "api.dingtalk.com" &&
        url.hostname !== "oapi.dingtalk.com")
    )
      return false;
    return (
      target.sessionWebhookExpiresAt === null ||
      target.sessionWebhookExpiresAt > Date.now()
    );
  }

  /**
   * 取访问令牌。
   *
   * 入站下载要把令牌刷新也纳入下载作用域：令牌缓存过期时这一段会发一次
   * POST，若它不在作用域里，账号边界的中止扫不到它，换号要等满这段超时，
   * 而且它返回后还会继续往下走（再发签名 URL 请求）。
   */
  private async getAccessToken(scope?: InboundMediaScope): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt - 60_000 > Date.now()) {
      return this.accessToken.value;
    }
    const body = await this.postJson(
      ACCESS_TOKEN_URL,
      {
        appKey: this.appKey,
        appSecret: this.appSecret,
      },
      undefined,
      { scope },
    );
    const value = stringField(body, "accessToken");
    if (!value) throw new Error("dingtalk access token response is invalid");
    const expiresIn = numberField(body, "expireIn") ?? 7_200;
    this.accessToken = {
      value,
      expiresAt: Date.now() + Math.max(60, expiresIn) * 1_000,
    };
    return value;
  }

  private async getOapiAccessToken(): Promise<string> {
    if (
      this.oapiAccessToken &&
      this.oapiAccessToken.expiresAt - 60_000 > Date.now()
    ) {
      return this.oapiAccessToken.value;
    }
    const url = new URL(OAPI_ACCESS_TOKEN_URL);
    url.searchParams.set("appkey", this.appKey);
    url.searchParams.set("appsecret", this.appSecret);
    const res = await this.fetchWithTimeout(url, {
      method: "GET",
      redirect: "error",
    });
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!res.ok)
      throw new Error(`dingtalk OAPI auth failed: HTTP ${res.status}`);
    const value = stringField(payload, "access_token");
    const errorCode = numberField(payload, "errcode");
    if (!value || (errorCode !== null && errorCode !== 0)) {
      throw new Error("dingtalk OAPI access token response is invalid");
    }
    const expiresIn = numberField(payload, "expires_in") ?? 7_200;
    this.oapiAccessToken = {
      value,
      expiresAt: Date.now() + Math.max(60, expiresIn) * 1_000,
    };
    return value;
  }

  private async uploadImageBytes(
    bytes: Uint8Array,
    mimeType: string,
    filename: string,
  ): Promise<string> {
    const token = await this.getOapiAccessToken();
    const url = new URL(OAPI_MEDIA_UPLOAD_URL);
    url.searchParams.set("access_token", token);
    url.searchParams.set("type", "image");
    const form = new FormData();
    const arrayBuffer = new Uint8Array(bytes).buffer;
    form.append("media", new Blob([arrayBuffer], { type: mimeType }), filename);
    const res = await this.fetchWithTimeout(url, {
      method: "POST",
      redirect: "error",
      body: form,
    });
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!res.ok)
      throw new Error(`dingtalk media upload failed: HTTP ${res.status}`);
    const errorCode = numberField(payload, "errcode");
    const rawMediaId = stringField(payload, "media_id");
    if (!rawMediaId || (errorCode !== null && errorCode !== 0)) {
      throw new Error("dingtalk media upload response is invalid");
    }
    return rawMediaId.startsWith("@") ? rawMediaId.slice(1) : rawMediaId;
  }

  private async postJson(
    url: string,
    body: Record<string, unknown>,
    accessToken?: string,
    opts?: { scope?: InboundMediaScope },
  ): Promise<unknown> {
    const { res, release, signal } = await this.fetchGuarded(
      url,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { "x-acs-dingtalk-access-token": accessToken } : {}),
        },
        body: JSON.stringify(body),
      },
      { scope: opts?.scope },
    );
    let payload: unknown = null;
    try {
      payload = (await res.json().catch((err: unknown) => {
        // 被账号边界中止时 body 读会失败：这不是「响应不是 JSON」，
        // 要把中止原样抛出去，调用方才知道是换代而不是响应异常。
        if (signal.aborted) throw err;
        return null;
      })) as unknown;
    } finally {
      release();
    }
    if (!res.ok)
      throw new Error(`dingtalk API request failed: HTTP ${res.status}`);
    if (isRecord(payload)) {
      const code = payload.code;
      const legacyCode = payload.errcode;
      if (
        (typeof code === "string" && code && code !== "0") ||
        (typeof code === "number" && code !== 0) ||
        (typeof legacyCode === "string" && legacyCode && legacyCode !== "0") ||
        (typeof legacyCode === "number" && legacyCode !== 0)
      ) {
        throw new Error("dingtalk API request returned an error");
      }
    }
    return payload;
  }

  private async fetchWithTimeout(
    input: Parameters<DingTalkFetch>[0],
    init: Parameters<DingTalkFetch>[1],
  ): Promise<Response> {
    const { res, release } = await this.fetchGuarded(input, init);
    release();
    return res;
  }

  /**
   * 带信号与截止时间的请求。
   *
   * 带 `scope` 的请求属于一条入站下载链：作用域中止时它立刻停，作用域已经
   * 中止时它不再发出（否则中止之后新生的请求又要排满一整段超时）。
   *
   * `release` 交给调用方在读完 body 之后再调用 —— 在此之前 controller 与定时器都
   * 留着：头部到达就撤掉定时器的话，body 卡住时既没有截止时间也无法再中止。
   */
  private async fetchGuarded(
    input: Parameters<DingTalkFetch>[0],
    init: Parameters<DingTalkFetch>[1],
    opts?: { scope?: InboundMediaScope },
  ): Promise<{ res: Response; release: () => void; signal: AbortSignal }> {
    if (this.closed) throw new Error("dingtalk API client is closed");
    const scope = opts?.scope;
    if (scope?.aborted)
      throw new Error("dingtalk inbound media scope is closed");
    const controller = new AbortController();
    const onScopeAbort = (): void => controller.abort();
    scope?.controller.signal.addEventListener("abort", onScopeAbort, {
      once: true,
    });
    this.activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    const release = (): void => {
      clearTimeout(timer);
      this.activeRequests.delete(controller);
      scope?.controller.signal.removeEventListener("abort", onScopeAbort);
    };
    try {
      const res = await this.fetcher(input, { ...init, signal: controller.signal });
      return { res, release, signal: controller.signal };
    } catch (err) {
      release();
      throw err;
    }
  }

  /**
   * 开一条入站下载链的作用域：账号边界中止时整条链一起停。
   *
   * 作用域由连接级信号收口：连接换代（信号中止）时在途链一起停，同代重连
   * （信号保留）时在途链继续跑完。信号已经中止就不再开新链。
   */
  private beginMediaScope(): InboundMediaScope {
    if (this.mediaScopeClosed)
      throw new Error("dingtalk inbound media scope is closed");
    if (this.inboundAbort?.aborted)
      throw new Error("dingtalk inbound media scope is closed");
    const controller = new AbortController();
    const scope: InboundMediaScope = {
      controller,
      aborted: false,
    };
    const onInboundAbort = (): void => {
      scope.aborted = true;
      controller.abort();
    };
    scope.onInboundAbort = onInboundAbort;
    this.inboundAbort?.addEventListener("abort", onInboundAbort, { once: true });
    this.activeMediaScopes.add(scope);
    return scope;
  }

  private endMediaScope(scope: InboundMediaScope): void {
    this.activeMediaScopes.delete(scope);
    if (scope.onInboundAbort)
      this.inboundAbort?.removeEventListener("abort", scope.onInboundAbort);
  }
}

function isAllowedMediaHost(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  return isKnownDingTalkMediaHostname(url.hostname);
}

function isKnownDingTalkMediaHostname(value: string): boolean {
  const hostname = value.toLowerCase();
  return (
    hostname === "dingtalk.com" ||
    hostname.endsWith(".dingtalk.com") ||
    hostname === "aliyuncs.com" ||
    hostname.endsWith(".aliyuncs.com") ||
    hostname === "alicdn.com" ||
    hostname.endsWith(".alicdn.com")
  );
}

function normalizeMediaDownloadUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol === "http:" && isKnownDingTalkMediaHostname(url.hostname)) {
    url.protocol = "https:";
  }
  return url.toString();
}

function validateDownloadedImage(bytes: Uint8Array): {
  buffer: Uint8Array;
  mimeType: string;
} {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DINGTALK_IMAGE_BYTES) {
    throw new Error("dingtalk media has an invalid image size");
  }
  const mimeType = detectImageMime(bytes);
  if (!mimeType) throw new Error("dingtalk media is not an image");
  return { buffer: bytes, mimeType };
}

function isRedirectResponse(response: Response): boolean {
  return [301, 302, 303, 307, 308].includes(response.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | null {
  if (!isRecord(value)) return null;
  return typeof value[key] === "string" && value[key] ? value[key] : null;
}

function numberField(value: unknown, key: string): number | null {
  if (!isRecord(value)) return null;
  return typeof value[key] === "number" && Number.isFinite(value[key])
    ? value[key]
    : null;
}

async function readBodyLimited(
  response: Response,
  maxBytes: number,
  sizeErrorMessage = "dingtalk media exceeds the image size limit",
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  signal?.throwIfAborted();
  const reader = response.body.getReader();
  const cancel = () => reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(sizeErrorMessage);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function detectImageMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(String.fromCharCode(...bytes.slice(0, 6)))
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "png";
  }
}
