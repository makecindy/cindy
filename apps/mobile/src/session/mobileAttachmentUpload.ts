import { apiFetchRaw } from '@/api/client';
import {
  assertMobileLegacyMediaAllowed,
  canUploadEncryptedMobileMedia,
  prepareMobileAgentNetMedia,
  tryUploadEncryptedMobileMedia,
} from '@/device-link/agentNetMediaRegistry';
import { fromBase64Url } from '@cindy/agent-net/portable';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { canMobilePeerUpload, tryMobilePeerUpload } from '@/device-link/peerFileRegistry';
import { DEVICE_LINK_API_BASE_URL, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { deviceLinkMediaApiBaseUrl, getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { isAttachmentOssRef, parseAttachmentOssRef } from '@/session/attachmentOssRef';
import {
  buildMobileUploadedAttachment,
  effectiveUploadMimeType,
  assertMobileDocumentSize,
  assertMobileOssAttachmentSize,
  isWithinMobileOssAttachmentLimit,
  extractRemoteFileExt,
} from '@/session/attachments';
import type { RemoteSerializedAttachment } from '@/session/types';
import {
  sha256MobileAttachmentBody,
  sha256MobileAttachmentFile,
  type MobileAttachmentChunkReader,
} from '@/session/mobileAttachmentSha256';

export interface MobileAttachmentUploadCandidate {
  name: string;
  size: number;
  mimeType?: string;
}

export interface MobileAttachmentPresignResult {
  putUrl: string;
  key: string;
  expiresAt: string;
  /**
   * 可选的加速线路签名地址:同一 bucket、同一 key、同样的签名头。服务端配置了加速
   * 线路才返回,只在普通地址传输失败后的那次重试使用;缺省时上传行为与原来完全一致。
   */
  accelerateUrl?: string;
}

export type MobileAttachmentUploadBody = BodyInit;

/** 原生文件直传实现(可注入,测试用):返回 HTTP 状态码;signal 中止时应尽快取消传输。 */
export type MobileAttachmentFileUploader = (
  putUrl: string,
  fileUri: string,
  headers: Record<string, string>,
  opts?: { signal?: AbortSignal; onProgress?: (bytesSent: number) => void },
) => Promise<{ status: number; body?: string }>;

interface UploadDeps {
  apiFetch?: typeof apiFetchRaw;
  fetch?: typeof fetch;
  uploadFile?: MobileAttachmentFileUploader;
  readFileChunk?: MobileAttachmentChunkReader;
  snapshotFile?: (uri: string) => Promise<{ uri: string; size: number; cleanup?: () => Promise<void> }>;
  retainImage?: (ref: string, uri: string) => Promise<void>;
}

/** presign 是小 POST,不该吃满默认 20s 超时;弱网抖动重试一次(重复 presign 无副作用,PUT 前不产生对象)。 */
const PRESIGN_TIMEOUT_MS = 12_000;
const PRESIGN_MAX_ATTEMPTS = 2;

// Preserve the existing helper import for upload callers.
export { effectiveUploadMimeType } from '@/session/attachments';

export async function presignMobileAttachmentUpload(
  candidate: MobileAttachmentUploadCandidate,
  options: { token: string | null; sharedTaskId?: string; deps?: UploadDeps },
  prepared?: () => void,
): Promise<MobileAttachmentPresignResult> {
  const guard = prepared ?? await prepareMobileAgentNetMedia();
  const apiFetch = options.deps?.apiFetch ?? apiFetchRaw;
  const result = await withTransientRemoteRetry(
    () => {
      guard();
      assertMobileLegacyMediaAllowed();
      return apiFetch<MobileAttachmentPresignResult>('/api/device-link/media/presign-put', {
        baseUrl: options.sharedTaskId ? getOfficialDeviceLinkApiBaseUrl() : DEVICE_LINK_API_BASE_URL,
        method: 'POST',
        token: options.token,
        timeoutMs: PRESIGN_TIMEOUT_MS,
        body: {
          size: candidate.size,
          contentType: effectiveUploadMimeType(candidate.mimeType),
          ext: uploadExtForName(candidate.name),
          ...(options.sharedTaskId ? { sharedTaskId: options.sharedTaskId } : {}),
        },
      });
    },
    { maxAttempts: PRESIGN_MAX_ATTEMPTS },
  );
  guard();
  return normalizePresignResult(result);
}

export async function putMobileAttachmentUpload(
  putUrl: string,
  body: MobileAttachmentUploadBody,
  mimeType: string | undefined,
  deps: UploadDeps = {},
  opts: Pick<UploadRecoveryOptions, 'accelerateUrl' | 'assertCurrent'> = {},
): Promise<void> {
  const fetchImpl = deps.fetch ?? fetch;
  await putAttachmentWithRecovery(putUrl, async (url, signal) => {
    const response = await fetchImpl(url, {
      method: 'PUT',
      headers: buildMobileAttachmentUploadHeaders(mimeType),
      body,
      signal,
    });
    return {
      status: response.status,
      body: response.ok ? undefined : await readResponseTextSafe(response),
    };
  }, opts);
}

function buildMobileAttachmentUploadHeaders(mimeType: string | undefined): Record<string, string> {
  return {
    // 恒发 Content-Type(缺失走 effectiveUploadMimeType 兜底),与 presign 同源同值,
    // 保证参与 OSS 签名的 header 两边永远一致。
    'Content-Type': effectiveUploadMimeType(mimeType),
    'x-oss-object-acl': 'private',
  };
}

/** 从 OSS 错误响应体提取 <Code>(SignatureDoesNotMatch / AccessDenied 等),定位 403 类失败用。 */
function extractOssErrorCode(body: string | undefined): string | null {
  const match = body?.match(/<Code>([^<]{1,64})<\/Code>/);
  return match ? match[1] : null;
}

/** 读失败响应体(测试 mock 可能没有 text();读不到不影响报错主流程)。 */
async function readResponseTextSafe(response: Response): Promise<string | undefined> {
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}

/**
 * 原生直传本地文件(expo-file-system createUploadTask)。
 * 不走 fetch(file://) + Response.blob():新架构运行时里 Response 会退化成 ArrayBuffer
 * 体,而 RN 的 Blob 不接受 ArrayBuffer 分片,直接抛
 * "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported"。
 * sessionType 必须显式 FOREGROUND:expo 默认 BACKGROUND 会把传输交给 iOS 的
 * nsurlsessiond 后台守护进程,该通道对交互式短上传有一族传输层玄学失败
 * (NSURLErrorDomain -1 / -997 / -999,线上实撞 Code=-1 "unknown error");
 * 用户停在输入框前台等结果,不需要后台会话语义,走进程内前台会话绕开。
 * 用 createUploadTask 而非 uploadAsync:UploadTask 有 cancelAsync,signal 中止
 * (超时 / 用户 X 掉)时能真正断掉传输,不再让僵死连接吊着调用方。
 * 动态 import 保证本模块在 vitest(node 环境)下可被导入——测试路径全部经 deps.uploadFile 注入。
 */
async function uploadFileNative(
  putUrl: string,
  fileUri: string,
  headers: Record<string, string>,
  opts: { signal?: AbortSignal; onProgress?: (bytesSent: number) => void } = {},
): Promise<{ status: number; body?: string }> {
  const FileSystem = await import('expo-file-system/legacy');
  if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
  const task = FileSystem.createUploadTask(putUrl, fileUri, {
    headers,
    httpMethod: 'PUT',
    sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
  }, (progress) => opts.onProgress?.(progress.totalBytesSent));
  const onAbort = () => {
    void task.cancelAsync().catch(() => undefined);
  };
  opts.signal?.addEventListener('abort', onAbort);
  try {
    const result = await task.uploadAsync();
    // 取消后 uploadAsync resolve undefined/null(而非 reject),归一化成异常让上层分诊。
    if (!result) throw new Error(uploadAbortedMessage());
    return { status: result.status, body: result.body };
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 同一份不可变字节最多两次 PUT，不重新创建附件或发送消息。服务端给了加速线路时，
 * 第二次改走加速地址（同一对象），否则仍重试原签名地址；次数与判定条件不变。
 */
const UPLOAD_TRANSPORT_ATTEMPTS = 2;
const PUT_IDLE_TIMEOUT_MS = 60_000;
const PUT_ATTEMPT_TIMEOUT_MS = 120_000;
const PUT_RETRY_DELAY_MS = 800;

// i18n 文案取值放函数里(而非模块顶层常量):模块顶层求值会把语言冻结在加载时刻,
// LocaleProvider 挂载后的语言切换就读不到,故在抛错点当场求值。
const uploadAbortedMessage = () => i18n.t('composer.upload.cancelled');
const uploadTimeoutMessage = () => i18n.t('composer.upload.timeout');

type RetryableUploadErrorCode = 'REQUEST_TIMEOUT' | 'NETWORK_UNAVAILABLE' | 'UPLOAD_RETRYABLE_HTTP';

function createRetryableUploadError(
  message: string,
  reason: RetryableUploadErrorCode,
  cause?: unknown,
): Error {
  const err = new Error(message) as Error & {
    retryable: true;
    retryableReason: RetryableUploadErrorCode;
    cause?: unknown;
  };
  err.retryable = true;
  err.retryableReason = reason;
  if (cause !== undefined) err.cause = cause;
  return err;
}

interface UploadRecoveryOptions {
  signal?: AbortSignal;
  assertCurrent?(): void;
  /** 最终失败后原生 PUT 仍迟到成功时，再回收中转对象。 */
  onLateSuccess?: () => void;
  /** 服务端签发的加速线路地址；只用于普通地址可重试失败后的那一次重试。 */
  accelerateUrl?: string;
}

async function putAttachmentWithRecovery(
  putUrl: string,
  send: (url: string, signal: AbortSignal, onProgress: (bytesSent: number) => void) => Promise<{ status: number; body?: string }>,
  opts: UploadRecoveryOptions = {},
  reportsProgress = false,
): Promise<void> {
  let terminalFailure = false;
  let lastError: unknown;
  try {
    for (let attempt = 0; attempt < UPLOAD_TRANSPORT_ATTEMPTS; attempt += 1) {
      if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
      opts.assertCurrent?.();
      const viaAccelerate = attempt > 0 && !!opts.accelerateUrl;
      const url = viaAccelerate ? opts.accelerateUrl! : putUrl;
      const controller = new AbortController();
      let rejectWait!: (error: Error) => void;
      const interrupted = new Promise<never>((_resolve, reject) => { rejectWait = reject; });
      const cancel = () => {
        rejectWait(new Error(uploadAbortedMessage()));
        controller.abort();
      };
      opts.signal?.addEventListener('abort', cancel);
      // Reject the JS wait independently of native cancellation. Some native calls
      // never settle even after cancelAsync; their late result cannot win this attempt.
      const expire = () => {
        rejectWait(createRetryableUploadError(uploadTimeoutMessage(), 'REQUEST_TIMEOUT'));
        controller.abort();
      };
      // fetch 没有进度事件，保留完整单次预算；原生上传有进度，只在字节停滞时判超时，
      // 不设总时限——附件不限大小，持续有进度的大文件不能被固定预算掐断。
      const timer = reportsProgress ? undefined : setTimeout(expire, PUT_ATTEMPT_TIMEOUT_MS);
      let idleTimer = setTimeout(expire, reportsProgress ? PUT_IDLE_TIMEOUT_MS : PUT_ATTEMPT_TIMEOUT_MS);
      let lastBytesSent = 0;
      let settled = false;
      const onProgress = (bytesSent: number) => {
        if (settled || controller.signal.aborted || !Number.isFinite(bytesSent) || bytesSent <= lastBytesSent) return;
        lastBytesSent = bytesSent;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(expire, PUT_IDLE_TIMEOUT_MS);
      };
      let result: { status: number; body?: string };
      try {
        result = await Promise.race([
          send(url, controller.signal, onProgress).then((value) => {
            if (terminalFailure && value.status >= 200 && value.status < 300) opts.onLateSuccess?.();
            return value;
          }),
          interrupted,
        ]);
      } catch (error) {
        if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
        lastError = controller.signal.aborted
          ? createRetryableUploadError(uploadTimeoutMessage(), 'REQUEST_TIMEOUT', error)
          : createRetryableUploadError(
              i18n.t('composer.upload.failedNetwork', { detail: summarizeTransportError(error) }),
              'NETWORK_UNAVAILABLE',
              error,
            );
        result = { status: 0 };
      } finally {
        settled = true;
        clearTimeout(timer);
        clearTimeout(idleTimer);
        opts.signal?.removeEventListener('abort', cancel);
      }
      if (result.status >= 200 && result.status < 300) {
        // 只记线路种类，不记地址：签名地址可直接复用上传。
        if (viaAccelerate) mobileDebugLog('info', 'device-link', 'attachment upload recovered via accelerate route');
        return;
      }
      if (result.status !== 0) {
        const code = extractOssErrorCode(result.body);
        const retryableHttp = result.status === 408 || result.status === 429 || result.status >= 500;
        const message = i18n.t('composer.upload.failedHttp', {
          status: result.status, code: code ? ` (${code})` : '',
        });
        lastError = retryableHttp
          ? createRetryableUploadError(message, 'UPLOAD_RETRYABLE_HTTP')
          : new Error(message);
        // 权限、签名和内容错误不会因重试恢复；仅自动恢复临时传输/服务错误。
        if (!retryableHttp) throw lastError;
      }
      if (attempt + 1 < UPLOAD_TRANSPORT_ATTEMPTS) {
        await new Promise<void>((resolve) => setTimeout(resolve, PUT_RETRY_DELAY_MS));
      }
    }
    throw lastError;
  } catch (error) {
    terminalFailure = true;
    throw error;
  }
}

export async function putMobileAttachmentUploadFromFile(
  putUrl: string,
  fileUri: string,
  mimeType: string | undefined,
  deps: UploadDeps = {},
  opts: UploadRecoveryOptions & { signedHeaders?: Readonly<Record<string, string>> } = {},
): Promise<void> {
  const uploadFile = deps.uploadFile ?? uploadFileNative;
  // Chat Server signs a different header set from device-link. Never add OSS
  // headers to an already signed request; preserve the device-link default.
  const headers = opts.signedHeaders ? { ...opts.signedHeaders } : buildMobileAttachmentUploadHeaders(mimeType);
  await putAttachmentWithRecovery(putUrl, (url, signal, onProgress) => uploadFile(url, fileUri, headers, { signal, onProgress }), opts, true);
}

/** 原生 NSError 描述冗长(整条预签名 URL 都在里面),截前段给用户当排查线索即可。 */
function summarizeTransportError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split('\n')[0] ?? raw;
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
}

/** 读本地文件字节数(拿不到时返回 0,由调用方决定兜底 / 报错)。 */
export async function statMobileAttachmentFileSize(uri: string): Promise<number> {
  const FileSystem = await import('expo-file-system/legacy');
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && typeof info.size === 'number' && Number.isFinite(info.size) ? info.size : 0;
}

export async function uploadMobileAttachment(
  candidate: MobileAttachmentUploadCandidate,
  body: MobileAttachmentUploadBody,
  options: { token: string | null; sharedTaskId?: string; deviceId?: string; id?: string; deps?: UploadDeps },
): Promise<RemoteSerializedAttachment> {
  // presign 前先校验体积:超出 OSS 上限的文件若先 presign + PUT、再在
  // buildMobileUploadedAttachment 处被拒,会在 device-link OSS 桶里留下永不被引用的孤儿对象。
  assertMobileDocumentSize(candidate.size);
  const prepared = await prepareMobileAgentNetMedia({ deviceId: options.deviceId });
  const encrypted = await tryUploadEncryptedMobileMedia({ deviceId: options.deviceId,
    size: candidate.size, contentType: effectiveUploadMimeType(candidate.mimeType), read: async (offset, length) => {
      if (body instanceof Blob) return new Uint8Array(await body.slice(offset, offset + length).arrayBuffer());
      if (body instanceof ArrayBuffer) return new Uint8Array(body, offset, length);
      if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset + offset, length);
      throw new Error('AGENT_NET_NATIVE_FILE_SOURCE_REQUIRED');
    } }, prepared);
  if (encrypted) {
    const attachment = buildMobileUploadedAttachment({ ...candidate, id: options.id, ossKey: encrypted.key, sha256: encrypted.sha256 });
    if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
    return attachment;
  }
  assertMobileOssAttachmentSize(candidate.size);
  const sha256 = await sha256MobileAttachmentBody(body, candidate.size);
  const presigned = await presignMobileAttachmentUpload(candidate, options, prepared);
  await putMobileAttachmentUpload(presigned.putUrl, body, candidate.mimeType, options.deps, {
    accelerateUrl: presigned.accelerateUrl,
    assertCurrent: prepared,
  });
  const attachment = buildMobileUploadedAttachment({
    id: options.id,
    ossKey: presigned.key,
    name: candidate.name,
    size: candidate.size,
    sha256,
    mimeType: candidate.mimeType,
  });
  if (!attachment) {
    throw new Error(i18n.t('composer.upload.noFileRead'));
  }
  return attachment;
}

/** uploadMobileAttachment 的本地文件版:presign 后由原生层直传 fileUri,全程不经 JS Blob。 */
export async function uploadMobileAttachmentFromFile(
  candidate: MobileAttachmentUploadCandidate,
  fileUri: string,
  options: {
    token: string | null;
    sharedTaskId?: string;
    deviceId?: string;
    id?: string;
    deps?: UploadDeps;
    signal?: AbortSignal;
    /** The outbox can remove a record without aborting its already-running upload. */
    isActive?: () => boolean;
  },
): Promise<RemoteSerializedAttachment> {
  const owner = getMobileAuthOwner();
  const route = getSelfHostedRelayRouteGeneration();
  const isActive = () => !!owner.accountKey && isMobileAuthOwnerCurrent(owner)
    && !options.signal?.aborted && (options.isActive?.() ?? true);
  assertMobileDocumentSize(candidate.size);
  const assertCurrent = () => { if (!isActive()) throw new Error('AGENT_NET_OWNER_CHANGED'); };
  const prepared = await prepareMobileAgentNetMedia({ deviceId: options.deviceId, signal: options.signal, assertCurrent });
  prepared();
  // 直连不设体积上限;超过 OSS 上限的附件只能直连——先确认直连可用(只查对端能力),
  // 不可用就在快照和摘要之前失败,不白复制、白读一遍数 GB 的文件。
  const peerCandidate = !!options.deviceId && !options.sharedTaskId;
  if (
    !isWithinMobileOssAttachmentLimit(candidate.size) &&
    !canUploadEncryptedMobileMedia(options.deviceId) &&
    !(peerCandidate && await canMobilePeerUpload(options.deviceId!, candidate.size))
  ) {
    assertMobileOssAttachmentSize(candidate.size);
  }
  const snapshot = options.deps?.snapshotFile
    ? await options.deps.snapshotFile(fileUri)
    : options.deps?.readFileChunk
      ? { uri: fileUri, size: candidate.size }
      : await snapshotMobileAttachmentFile(fileUri);
  // Both the composer and the background outbox upload here. Keep the exact hashed
  // snapshot before cleanup; retaining only in the composer loses background sends.
  const retain = async (attachment: RemoteSerializedAttachment) => {
    if (attachment.category === 'image' && isActive()) {
      try {
        if (options.deps?.retainImage) {
          await options.deps.retainImage(attachment.url ?? attachment.path, snapshot.uri);
        } else {
          const { registerSentAttachmentThumb } = await import('@/session/sentAttachmentThumbStore');
          await registerSentAttachmentThumb(attachment.url ?? attachment.path, snapshot.uri, undefined, isActive);
        }
      } catch { /* Optional local copy must not turn a completed upload into a failed send. */ }
    }
    return attachment;
  };
  try {
    if (snapshot.size !== candidate.size) {
      throw new Error(`Attachment size changed: expected ${candidate.size}, actual ${snapshot.size}`);
    }
    const encrypted = await tryUploadEncryptedMobileMedia({ deviceId: options.deviceId,
      size: candidate.size, contentType: effectiveUploadMimeType(candidate.mimeType), signal: options.signal,
      assertCurrent,
      read: async (offset, length) => {
        const base64 = options.deps?.readFileChunk ? await options.deps.readFileChunk(snapshot.uri, offset, length)
          : await (await import('expo-file-system/legacy')).readAsStringAsync(snapshot.uri, { encoding: 'base64', position: offset, length });
        return fromBase64Url(base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      } }, prepared);
    if (encrypted) {
      const attachment = buildMobileUploadedAttachment({ ...candidate, id: options.id, ossKey: encrypted.key, sha256: encrypted.sha256 });
      if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
      return await retain(attachment);
    }
    const sha256 = await sha256MobileAttachmentFile(snapshot.uri, candidate.size, {
      readChunk: options.deps?.readFileChunk,
      signal: options.signal,
    });
    if (peerCandidate) {
      prepared();
      const peerRef = await tryMobilePeerUpload(options.deviceId!, snapshot.uri, {
        size: candidate.size, sha256, mimeType: candidate.mimeType, originalName: candidate.name,
      }, options.signal);
      if (peerRef) {
        const attachment = buildMobileUploadedAttachment({ ...candidate, sha256, peerRef, id: options.id });
        if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
        return await retain(attachment);
      }
      // 直连没走通:OSS 保底只收上限以内的附件,presign 前拦下,避免孤儿对象。
      assertMobileOssAttachmentSize(candidate.size);
    }
    const presigned = await presignMobileAttachmentUpload(candidate, options, prepared);
    const discard = async () => {
      if (isMobileAuthOwnerCurrent(owner) && route === getSelfHostedRelayRouteGeneration()) {
        await deleteMobileAttachmentUpload(presigned.key, options).catch(() => undefined);
      }
    };
    try {
      await putMobileAttachmentUploadFromFile(
        presigned.putUrl,
        snapshot.uri,
        candidate.mimeType,
        options.deps,
        {
          signal: options.signal,
          assertCurrent: prepared,
          accelerateUrl: presigned.accelerateUrl,
          onLateSuccess: () => { void discard(); },
        },
      );
    } catch (error) {
      await discard();
      throw error;
    }
    const attachment = buildMobileUploadedAttachment({
      id: options.id,
      ossKey: presigned.key,
      name: candidate.name,
      size: candidate.size,
      sha256,
      mimeType: candidate.mimeType,
    });
    if (!attachment) {
      throw new Error(i18n.t('composer.upload.noFileRead'));
    }
    return await retain(attachment);
  } finally {
    await snapshot.cleanup?.()?.catch(() => undefined);
  }
}

async function snapshotMobileAttachmentFile(uri: string): Promise<{
  uri: string;
  size: number;
  cleanup: () => Promise<void>;
}> {
  const FileSystem = await import('expo-file-system/legacy');
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error(i18n.t('composer.upload.snapshotFailedNoCacheDir'));
  const snapshotUri = `${dir}device-link-upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await FileSystem.copyAsync({ from: uri, to: snapshotUri });
  const info = await FileSystem.getInfoAsync(snapshotUri);
  if (!info.exists || typeof info.size !== 'number') {
    await FileSystem.deleteAsync(snapshotUri, { idempotent: true }).catch(() => undefined);
    throw new Error(i18n.t('composer.upload.snapshotFailed'));
  }
  return {
    uri: snapshotUri,
    size: info.size,
    cleanup: () => FileSystem.deleteAsync(snapshotUri, { idempotent: true }),
  };
}

/** 删除中转区对象(owner 校验在服务端)。 */
export async function deleteMobileAttachmentUpload(
  ossKey: string,
  options: { token: string | null; deps?: UploadDeps },
): Promise<void> {
  const apiFetch = options.deps?.apiFetch ?? apiFetchRaw;
  await apiFetch<{ deleted: boolean }>('/api/device-link/media', {
    baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
    method: 'DELETE',
    token: options.token,
    body: { key: ossKey },
  });
}

/**
 * 移除未发送附件时回收中转区对象(best-effort)。已上传的本机文件在被 X 掉后不再有任何
 * 引用,不回收会留下 OSS 孤儿对象直到桶生命周期清理。非 `cindy-oss-attach` 引用(远端路径
 * 附件)没有中转对象,直接跳过;删除失败静默——桶生命周期兜底,不值得打断移除交互。
 */
export function discardMobileUploadedAttachment(
  attachment: { path?: string },
  options: { getToken: () => Promise<string | null>; deps?: UploadDeps },
): void {
  const ref = typeof attachment.path === 'string' && isAttachmentOssRef(attachment.path)
    ? parseAttachmentOssRef(attachment.path)
    : null;
  if (!ref) return;
  void (async () => {
    try {
      const token = await options.getToken();
      if (!token) return;
      await deleteMobileAttachmentUpload(ref.ossKey, {
        token,
        deps: options.deps,
      });
    } catch {
      // best-effort:失败静默,桶生命周期兜底。
    }
  })();
}

function uploadExtForName(name: string): string {
  const ext = extractRemoteFileExt(name).replace(/^\.+/, '');
  return ext || 'bin';
}

function normalizePresignResult(value: MobileAttachmentPresignResult): MobileAttachmentPresignResult {
  if (!value || typeof value.putUrl !== 'string' || typeof value.key !== 'string') {
    throw new Error(i18n.t('composer.upload.invalidUploadUrl'));
  }
  // 加速地址是可选的兜底：缺失或形状不对时直接忽略，回到只用 putUrl 的原有行为。
  let accelerateUrl: string | undefined;
  if (typeof value.accelerateUrl === 'string' && value.accelerateUrl !== value.putUrl) {
    try {
      const parsed = new URL(value.accelerateUrl);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        // 保留原签名地址，不经 URL 重新序列化。
        accelerateUrl = value.accelerateUrl;
      }
    } catch { /* 可选地址无法解析时仍重试普通线路。 */ }
  }
  return {
    putUrl: value.putUrl,
    key: value.key,
    expiresAt: typeof value.expiresAt === 'string' ? value.expiresAt : '',
    ...(accelerateUrl ? { accelerateUrl } : {}),
  };
}
