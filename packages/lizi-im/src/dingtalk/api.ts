import { randomUUID } from "node:crypto";

const ACCESS_TOKEN_URL = "https://api.dingtalk.com/v1.0/oauth2/accessToken";
const OAPI_ACCESS_TOKEN_URL = "https://oapi.dingtalk.com/gettoken";
const OAPI_MEDIA_UPLOAD_URL = "https://oapi.dingtalk.com/media/upload";
const DOWNLOAD_URL =
  "https://api.dingtalk.com/v1.0/robot/messageFiles/download";
const DIRECT_SEND_URL =
  "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
const GROUP_SEND_URL = "https://api.dingtalk.com/v1.0/robot/groupMessages/send";
const CARD_CREATE_AND_DELIVER_URL =
  "https://api.dingtalk.com/v1.0/card/instances/createAndDeliver";
const CARD_INSTANCES_URL = "https://api.dingtalk.com/v1.0/card/instances";
const CARD_STREAMING_URL = "https://api.dingtalk.com/v1.0/card/streaming";
export const MAX_DINGTALK_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_DINGTALK_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_DINGTALK_VOICE_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS = 3;
const HTTP_TIMEOUT_MS = 30_000;
/** 旧版接口的凭证失效错误码: 40014 不合法的 access_token, 42001 access_token 超时。 */
const OAPI_TOKEN_REJECTED_CODES: ReadonlySet<number> = new Set([40014, 42001]);
const UNAUTHORIZED_MESSAGE = "dingtalk API request failed: HTTP 401";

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

export type DingTalkMediaKind = "image" | "file" | "video" | "voice";

export interface DingTalkCardSpec {
  templateId: string;
  outTrackId: string;
  params: Record<string, string>;
  callback: boolean;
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

export class DingTalkApiClient {
  private accessToken: AccessTokenCache | null = null;
  private oapiAccessToken: AccessTokenCache | null = null;
  private readonly activeRequests = new Set<AbortController>();
  private closed = false;

  constructor(
    private readonly appKey: string,
    private readonly appSecret: string,
    private readonly fetcher: DingTalkFetch = fetch,
  ) {}

  clearAccessToken(): void {
    this.accessToken = null;
    this.oapiAccessToken = null;
  }

  close(): void {
    this.closed = true;
    this.accessToken = null;
    this.oapiAccessToken = null;
    for (const controller of this.activeRequests) controller.abort();
    this.activeRequests.clear();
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

  async sendMarkdown(target: DingTalkOutboundTarget, text: string, assertCurrent?: () => void): Promise<void> {
    const markdown = { title: markdownTitle(text), text };
    await this.sendReply(
      target,
      { msgtype: "markdown", markdown },
      "sampleMarkdown",
      markdown,
      assertCurrent,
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
    const recipient = target.kind === "group"
      ? { openConversationId: target.id }
      : { userIds: [target.id] };
    await this.authedJson(
      "POST",
      target.kind === "group" ? GROUP_SEND_URL : DIRECT_SEND_URL,
      {
        robotCode: this.appKey,
        ...recipient,
        msgKey,
        msgParam: JSON.stringify(params),
      },
      assertCurrent,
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
    const rawMediaId = await this.uploadMedia(
      "image",
      bytes,
      filename || `image.${extensionForMime(mimeType)}`,
      mimeType,
    );
    return rawMediaId.startsWith("@") ? rawMediaId.slice(1) : rawMediaId;
  }

  async sendUploadedImage(
    target: DingTalkOutboundTarget,
    mediaId: string,
  ): Promise<void> {
    await this.sendMessage(target, "sampleImageMsg", { photoURL: `@${mediaId}` });
  }

  async sendMessage(
    target: DingTalkOutboundTarget,
    msgKey: string,
    msgParam: Record<string, unknown>,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    const recipient = target.kind === "group"
      ? { openConversationId: target.id }
      : { userIds: [target.id] };
    await this.authedJson(
      "POST",
      target.kind === "group" ? GROUP_SEND_URL : DIRECT_SEND_URL,
      {
        robotCode: this.appKey,
        ...recipient,
        msgKey,
        msgParam: JSON.stringify(msgParam),
      },
      assertCurrent,
    );
  }

  async createAndDeliverCard(
    target: DingTalkOutboundTarget,
    card: DingTalkCardSpec,
  ): Promise<void> {
    const extension = { dynamicSummary: "true" };
    const space = target.kind === "group"
      ? {
          openSpaceId: `dtv1.card//IM_GROUP.${target.id}`,
          imGroupOpenSpaceModel: { supportForward: !card.callback },
          imGroupOpenDeliverModel: { robotCode: this.appKey, extension },
        }
      : {
          openSpaceId: `dtv1.card//IM_ROBOT.${target.id}`,
          imRobotOpenSpaceModel: { supportForward: !card.callback },
          imRobotOpenDeliverModel: {
            spaceType: "IM_ROBOT",
            robotCode: this.appKey,
            extension,
          },
        };
    const response = await this.authedJson(
      "POST",
      CARD_CREATE_AND_DELIVER_URL,
      {
        cardTemplateId: card.templateId,
        outTrackId: card.outTrackId,
        cardData: { cardParamMap: card.params },
        ...(card.callback ? { callbackType: "STREAM" } : {}),
        userIdType: 1,
        ...space,
      },
    );
    const result = isRecord(response) && isRecord(response.result) ? response.result : null;
    const deliveries = Array.isArray(result?.deliverResults) ? result.deliverResults : [];
    if (
      (isRecord(response) && response.success === false) ||
      result?.success === false ||
      deliveries.some((item) => isRecord(item) && item.success === false)
    ) {
      throw new Error("dingtalk card delivery was rejected");
    }
  }

  async updateCard(outTrackId: string, params: Record<string, string>): Promise<void> {
    const response = await this.authedJson(
      "PUT",
      CARD_INSTANCES_URL,
      {
        outTrackId,
        cardData: { cardParamMap: params },
        cardUpdateOptions: { updateCardDataByKey: true },
      },
    );
    if (isRecord(response) && response.success === false) {
      throw new Error("dingtalk card update was rejected");
    }
  }

  async streamCard(
    outTrackId: string,
    key: string,
    content: string,
    finalize: boolean,
  ): Promise<void> {
    const response = await this.authedJson(
      "PUT",
      CARD_STREAMING_URL,
      {
        outTrackId,
        guid: randomUUID(),
        key,
        content,
        isFull: true,
        isFinalize: finalize,
        isError: false,
      },
    );
    if (isRecord(response) && response.success === false) {
      throw new Error("dingtalk card streaming was rejected");
    }
  }

  async downloadImage(
    downloadCode: string,
    guardedMediaFetcher?: DingTalkMediaFetcher,
  ): Promise<{ buffer: Uint8Array; mimeType: string }> {
    const response = await this.authedJson(
      "POST",
      DOWNLOAD_URL,
      { downloadCode, robotCode: this.appKey },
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
    const res = await this.fetchTrustedMedia(normalizedDownloadUrl);
    if (!res.ok)
      throw new Error(`dingtalk media download failed: HTTP ${res.status}`);
    const declaredLength = Number(res.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_DINGTALK_IMAGE_BYTES) {
      throw new Error("dingtalk media exceeds the image size limit");
    }
    return validateDownloadedImage(
      await readBodyLimited(res, MAX_DINGTALK_IMAGE_BYTES),
    );
  }

  async downloadFile(
    downloadCode: string,
    maxBytes: number,
    guardedMediaFetcher?: DingTalkMediaFetcher,
  ): Promise<Uint8Array> {
    const response = await this.authedJson(
      "POST",
      DOWNLOAD_URL,
      { downloadCode, robotCode: this.appKey },
    );
    const downloadUrl = stringField(response, "downloadUrl");
    if (!downloadUrl)
      throw new Error("dingtalk media response missing downloadUrl");
    const normalizedDownloadUrl = normalizeMediaDownloadUrl(downloadUrl);
    let bytes: Uint8Array;
    if (guardedMediaFetcher) {
      try {
        bytes = (await guardedMediaFetcher(normalizedDownloadUrl, maxBytes)).buffer;
      } catch {
        throw new Error("dingtalk guarded media download failed");
      }
    } else {
      const res = await this.fetchTrustedMedia(normalizedDownloadUrl);
      if (!res.ok)
        throw new Error(`dingtalk media download failed: HTTP ${res.status}`);
      if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
        await res.body?.cancel();
        throw new Error("dingtalk media exceeds the file size limit");
      }
      bytes = await readBodyLimited(res, maxBytes);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      throw new Error("dingtalk media has an invalid file size");
    }
    return bytes;
  }

  private async fetchTrustedMedia(downloadUrl: string): Promise<Response> {
    let currentUrl = new URL(downloadUrl);
    for (let redirects = 0; redirects <= MAX_MEDIA_REDIRECTS; redirects += 1) {
      if (!isAllowedMediaHost(currentUrl)) {
        throw new Error("dingtalk media response returned an untrusted URL");
      }
      const response = await this.fetchWithTimeout(currentUrl, {
        redirect: "manual",
      });
      if (!isRedirectResponse(response)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) {
        throw new Error("dingtalk media redirect is missing a location");
      }
      if (redirects === MAX_MEDIA_REDIRECTS) {
        throw new Error("dingtalk media response has too many redirects");
      }
      currentUrl = new URL(location, currentUrl);
    }
    throw new Error("dingtalk media response has too many redirects");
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

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt - 60_000 > Date.now()) {
      return this.accessToken.value;
    }
    const body = await this.postJson(ACCESS_TOKEN_URL, {
      appKey: this.appKey,
      appSecret: this.appSecret,
    });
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

  async uploadMedia(
    kind: DingTalkMediaKind,
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<string> {
    const limit = kind === "voice" ? MAX_DINGTALK_VOICE_BYTES : MAX_DINGTALK_FILE_BYTES;
    if (bytes.byteLength === 0 || bytes.byteLength > limit) {
      throw new Error("dingtalk outbound media has an invalid size");
    }
    const arrayBuffer = new Uint8Array(bytes).buffer;
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.getOapiAccessToken();
      const url = new URL(OAPI_MEDIA_UPLOAD_URL);
      url.searchParams.set("access_token", token);
      url.searchParams.set("type", kind);
      const form = new FormData();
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
      if (attempt === 0 && errorCode !== null && OAPI_TOKEN_REJECTED_CODES.has(errorCode)) {
        // 凭证在钉钉侧已失效(本地缓存还没到期): 作废缓存, 重取一次再传。
        if (this.oapiAccessToken?.value === token) this.oapiAccessToken = null;
        continue;
      }
      const rawMediaId = stringField(payload, "media_id");
      if (!rawMediaId || (errorCode !== null && errorCode !== 0)) {
        throw new Error("dingtalk media upload response is invalid");
      }
      return rawMediaId;
    }
  }

  /**
   * 带应用凭证调用开放平台接口。凭证在钉钉侧已失效(HTTP 401, 本地缓存还没到期)时
   * 作废缓存、重取一次再调; 401 表示请求被拒、没有生效, 重发不会重复投递。
   */
  private async authedJson(
    method: "POST" | "PUT",
    url: string,
    body: Record<string, unknown>,
    assertCurrent?: () => void,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.getAccessToken();
      assertCurrent?.();
      try {
        return await this.requestJson(method, url, body, token);
      } catch (error) {
        if (attempt > 0 || !isUnauthorizedError(error)) throw error;
        if (this.accessToken?.value === token) this.accessToken = null;
      }
    }
  }

  private postJson(
    url: string,
    body: Record<string, unknown>,
    accessToken?: string,
  ): Promise<unknown> {
    return this.requestJson("POST", url, body, accessToken);
  }

  private async requestJson(
    method: "POST" | "PUT",
    url: string,
    body: Record<string, unknown>,
    accessToken?: string,
  ): Promise<unknown> {
    const res = await this.fetchWithTimeout(url, {
      method,
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken ? { "x-acs-dingtalk-access-token": accessToken } : {}),
      },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as unknown;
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
    if (this.closed) throw new Error("dingtalk API client is closed");
    const controller = new AbortController();
    this.activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      return await this.fetcher(input, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      this.activeRequests.delete(controller);
    }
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

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof Error && error.message === UNAUTHORIZED_MESSAGE;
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
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("dingtalk media exceeds the image size limit");
      }
      chunks.push(value);
    }
  } finally {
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

export function detectImageMime(bytes: Uint8Array): string | null {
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
