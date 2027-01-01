import { apiFetchRaw } from '@/api/client';
import {
  acknowledgeNativeBackgroundUpload,
  attachNativeBackgroundUpload,
  createBackgroundUploadTransferId,
  getNativeBackgroundUploadResult,
  isAppInForeground,
  isNativeBackgroundUploadSupported,
  subscribeAppStateChange,
  uploadFileInBackground,
} from '@/session/nativeBackgroundUpload';
import {
  assertMobileLegacyMediaAllowed,
  canUploadEncryptedMobileMedia,
  prepareMobileAgentNetMedia,
  tryUploadEncryptedMobileMedia,
} from '@/device-link/agentNetMediaRegistry';
import {
  DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS,
  DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS,
  DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC,
  directUploadPrimaryCutoffMs,
  isSlowDirectUpload,
  type DirectMediaRouteState,
} from '@cindy/agent-net-protocol';
import { fromBase64Url } from '@cindy/agent-net/portable';
import { isScopedPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileAgentNetMediaRoute } from '@/device-link/agentNetMediaRouteStore';
import {
  canAttemptMobilePeerUpload,
  canMobilePeerUpload,
  peerStreamPath,
  peerStreamTransport,
  tryMobilePeerUpload,
  waitForMobilePeerUpload,
} from '@/device-link/peerFileRegistry';
import { BACKGROUND_TRANSITION_TIMEOUT_MS } from '@/device-link/backgroundConnection';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { DEVICE_LINK_API_BASE_URL, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { deviceLinkMediaApiBaseUrl, getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { AttachmentUploadTiming } from './mobileLocalAttachmentUpload';
import { noteAccountRequestFailure } from '@/device-link/remoteAccessTargets';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { isAttachmentOssRef, parseAttachmentOssRef } from '@/session/attachmentOssRef';
import { AttachmentCopyError } from '@/session/attachmentUploadFailure';
import { prepareFileUploadActivity } from './fileUploadBackground';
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
  type MobileAttachmentFileOpener,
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
  accelerateUrl?: string;
}

export type MobileAttachmentUploadBody = BodyInit;

export type MobileAttachmentFileUploader = (
  putUrl: string,
  fileUri: string,
  headers: Record<string, string>,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (bytesSent: number) => void;
    transferId?: string;
    persistResult?: boolean;
  },
) => Promise<{ status: number; body?: string }>;

export interface MobileAttachmentOssPendingTransfer {
  transferId: string;
  kind: 'oss';
  key?: string;
  sha256?: string;
  mimeType?: string;
  expiresAt?: string;
}

interface UploadDeps {
  apiFetch?: typeof apiFetchRaw;
  fetch?: typeof fetch;
  uploadFile?: MobileAttachmentFileUploader;
  readFileChunk?: MobileAttachmentChunkReader;
  openFile?: MobileAttachmentFileOpener;
  snapshotFile?: (uri: string) => Promise<{ uri: string; size: number; cleanup?: () => Promise<void> }>;
  retainImage?: (ref: string, uri: string) => Promise<void>;
}

const PRESIGN_TIMEOUT_MS = 12_000;
const PRESIGN_MAX_ATTEMPTS = 2;
const SMALL_MEDIA_STREAM_FALLBACK_BYTES = 256 * 1024;

export { effectiveUploadMimeType } from '@/session/attachments';

function isLegacyPresignCleanupAllowed(
  owner: ReturnType<typeof getMobileAuthOwner>,
  route: number,
): boolean {
  if (!isMobileAuthOwnerCurrent(owner) || route !== getSelfHostedRelayRouteGeneration()) {
    return false;
  }
  try {
    assertMobileLegacyMediaAllowed();
    return true;
  } catch {
    return false;
  }
}

export async function presignMobileAttachmentUpload(
  candidate: MobileAttachmentUploadCandidate,
  options: { token: string | null; sharedTaskId?: string; deps?: UploadDeps },
  prepared?: () => void,
): Promise<MobileAttachmentPresignResult> {
  const owner = getMobileAuthOwner();
  const route = getSelfHostedRelayRouteGeneration();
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
      }).catch((error: unknown) => {
        noteAccountRequestFailure(error, options.sharedTaskId);
        throw error;
      });
    },
    { maxAttempts: PRESIGN_MAX_ATTEMPTS },
  );
  const normalized = normalizePresignResult(result);
  try {
    guard();
  } catch (error) {
    if (isLegacyPresignCleanupAllowed(owner, route)) {
      await deleteMobileAttachmentUpload(normalized.key, options).catch(() => undefined);
    }
    throw error;
  }
  return normalized;
}

async function hashAndPresignAttachment(
  sha256Promise: Promise<string>,
  candidate: MobileAttachmentUploadCandidate,
  options: { token: string | null; sharedTaskId?: string; deps?: UploadDeps },
  prepared: () => void,
  owner: ReturnType<typeof getMobileAuthOwner>,
  route: number,
  onPresignFailure?: () => void,
): Promise<[string, MobileAttachmentPresignResult]> {
  const discardKey = async (key: string) => {
    if (isLegacyPresignCleanupAllowed(owner, route)) {
      await deleteMobileAttachmentUpload(key, options).catch(() => undefined);
    }
  };
  let parallelFailed = false;
  let presignedKey: string | null = null;
  const presignPromise = presignMobileAttachmentUpload(candidate, options, prepared).then(
    (result) => {
      presignedKey = result.key;
      if (parallelFailed) {
        void discardKey(result.key);
      }
      return result;
    },
    (error) => {
      onPresignFailure?.();
      throw error;
    },
  );
  void sha256Promise.catch(() => undefined);
  void presignPromise.catch(() => undefined);
  try {
    return await Promise.all([sha256Promise, presignPromise]);
  } catch (error) {
    parallelFailed = true;
    if (presignedKey) {
      await discardKey(presignedKey);
    }
    throw error;
  }
}

export async function putMobileAttachmentUpload(
  putUrl: string,
  body: MobileAttachmentUploadBody,
  mimeType: string | undefined,
  deps: UploadDeps = {},
  opts: Pick<UploadRecoveryOptions, 'accelerateUrl' | 'assertCurrent' | 'sizeBytes' | 'mediaRoute'> = {},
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
    'Content-Type': effectiveUploadMimeType(mimeType),
    'x-oss-object-acl': 'private',
  };
}

function extractOssErrorCode(body: string | undefined): string | null {
  const match = body?.match(/<Code>([^<]{1,64})<\/Code>/);
  return match ? match[1] : null;
}

async function readResponseTextSafe(response: Response): Promise<string | undefined> {
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}

async function uploadFileNative(
  putUrl: string,
  fileUri: string,
  headers: Record<string, string>,
  opts: {
    signal?: AbortSignal;
    onProgress?: (bytesSent: number) => void;
    transferId?: string;
    persistResult?: boolean;
  } = {},
): Promise<{ status: number; body?: string }> {
  if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
  if (isNativeBackgroundUploadSupported()) {
    return uploadFileInBackground(putUrl, fileUri, headers, {
      signal: opts.signal,
      onProgress: opts.onProgress,
      transferId: opts.transferId,
      persistResult: opts.persistResult,
    });
  }
  const FileSystem = await import('expo-file-system/legacy');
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
    if (!result) throw new Error(uploadAbortedMessage());
    return { status: result.status, body: result.body };
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

const UPLOAD_TRANSPORT_ATTEMPTS = 2;
const PUT_IDLE_TIMEOUT_MS = 60_000;
const PUT_ATTEMPT_TIMEOUT_MS = 120_000;
const PUT_RETRY_DELAY_MS = 800;

const uploadAbortedMessage = () => i18n.t('composer.upload.cancelled');
const uploadTimeoutMessage = () => i18n.t('composer.upload.timeout');

type RetryableUploadErrorCode = 'REQUEST_TIMEOUT' | 'NETWORK_UNAVAILABLE' | 'UPLOAD_RETRYABLE_HTTP';

function createRetryableUploadError(
  message: string,
  reason: RetryableUploadErrorCode,
  cause?: unknown,
  status?: number,
): Error {
  const err = new Error(message) as Error & {
    retryable: true;
    retryableReason: RetryableUploadErrorCode;
    status?: number;
    cause?: unknown;
  };
  err.retryable = true;
  err.retryableReason = reason;
  if (typeof status === 'number' && Number.isInteger(status) && status > 0) err.status = status;
  if (cause !== undefined) err.cause = cause;
  return err;
}

interface UploadRecoveryOptions {
  signal?: AbortSignal;
  assertCurrent?(): void;
  onLateSuccess?: () => void;
  accelerateUrl?: string;
  sizeBytes?: number;
  mediaRoute?: DirectMediaRouteState;
  onProgress?: (loaded: number, total: number) => void;
  restartProgress?: () => (loaded: number, total: number) => void;
  backgroundManaged?: boolean;
}

function primaryUploadCutoffMs(sizeBytes: number | undefined, reportsProgress: boolean): number {
  if (reportsProgress) return directUploadPrimaryCutoffMs(sizeBytes ?? 1);
  if (sizeBytes === undefined) return DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS;
  const scaled = Math.ceil(Math.max(1, sizeBytes) / DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC) * 1000;
  return Math.max(directUploadPrimaryCutoffMs(sizeBytes), Math.min(PUT_ATTEMPT_TIMEOUT_MS, scaled));
}

async function putAttachmentWithRecovery(
  putUrl: string,
  send: (url: string, signal: AbortSignal, onProgress: (bytesSent: number) => void, transferId?: string) => Promise<{ status: number; body?: string }>,
  opts: UploadRecoveryOptions = {},
  reportsProgress = false,
  prepareTransfer?: () => Promise<string>,
): Promise<void> {
  let terminalFailure = false;
  let lastError: unknown;
  let reportProgress = opts.onProgress;
  const hasAccelerate = !!opts.accelerateUrl;
  const preferAccelerateFirst = hasAccelerate && (opts.mediaRoute?.prefersAccelerate() ?? false);
  const primaryCutoffMs = hasAccelerate ? primaryUploadCutoffMs(opts.sizeBytes, reportsProgress) : undefined;
  const plan: Array<{ viaAccelerate: boolean; probingPrimary: boolean }> = hasAccelerate
    ? (preferAccelerateFirst
        ? [{ viaAccelerate: true, probingPrimary: false }, { viaAccelerate: false, probingPrimary: false }]
        : [{ viaAccelerate: false, probingPrimary: true }, { viaAccelerate: true, probingPrimary: false }])
    : Array.from({ length: UPLOAD_TRANSPORT_ATTEMPTS }, () => ({ viaAccelerate: false, probingPrimary: false }));
  let primaryProbeAborted = false;
  try {
    for (let attempt = 0; attempt < plan.length; attempt += 1) {
      if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
      opts.assertCurrent?.();
      const transferId = prepareTransfer ? await prepareTransfer() : undefined;
      if (prepareTransfer) {
        if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
        opts.assertCurrent?.();
      }
      const { viaAccelerate, probingPrimary } = plan[attempt]!;
      const url = viaAccelerate ? opts.accelerateUrl! : putUrl;
      const attemptStartedAt = Date.now();
      const controller = new AbortController();
      let rejectWait!: (error: Error) => void;
      const interrupted = new Promise<never>((_resolve, reject) => { rejectWait = reject; });
      const cancel = () => {
        rejectWait(new Error(uploadAbortedMessage()));
        controller.abort();
      };
      opts.signal?.addEventListener('abort', cancel);
      let timedOutByProbe = false;
      const expire = () => {
        if (probingPrimary) timedOutByProbe = true;
        rejectWait(createRetryableUploadError(uploadTimeoutMessage(), 'REQUEST_TIMEOUT'));
        controller.abort();
      };
      const attemptTimeoutMs = probingPrimary ? primaryCutoffMs! : PUT_ATTEMPT_TIMEOUT_MS;
      const idleTimeoutMs = probingPrimary ? primaryCutoffMs! : (reportsProgress ? PUT_IDLE_TIMEOUT_MS : PUT_ATTEMPT_TIMEOUT_MS);
      const isAppActive = () => isAppInForeground();
      const backgroundManaged = opts.backgroundManaged === true;
      let timer: ReturnType<typeof setTimeout> | undefined = reportsProgress ? undefined : setTimeout(expire, attemptTimeoutMs);
      let idleTimer: ReturnType<typeof setTimeout> | undefined = (!backgroundManaged || isAppActive())
        ? setTimeout(expire, idleTimeoutMs)
        : undefined;
      let lastBytesSent = 0;
      let settled = false;
      let slowProbeTimer: ReturnType<typeof setTimeout> | undefined = probingPrimary && reportsProgress && (!backgroundManaged || isAppActive())
        ? setTimeout(() => {
            if (settled || controller.signal.aborted) return;
            if (backgroundManaged && !isAppActive()) return;
            const elapsedMs = Date.now() - attemptStartedAt;
            const fullySent = opts.sizeBytes !== undefined && lastBytesSent >= opts.sizeBytes;
            if (!fullySent && (lastBytesSent === 0 || isSlowDirectUpload(lastBytesSent, elapsedMs))) {
              expire();
            }
          }, DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS)
        : undefined;
      const appStateSub = backgroundManaged
        ? subscribeAppStateChange((state) => {
            if (settled || controller.signal.aborted) return;
            if (state === 'active') {
              if (!idleTimer) idleTimer = setTimeout(expire, idleTimeoutMs);
            } else {
              if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
              if (slowProbeTimer) { clearTimeout(slowProbeTimer); slowProbeTimer = undefined; }
            }
          })
        : null;
      const onProgress = (bytesSent: number) => {
        if (settled || controller.signal.aborted || !Number.isFinite(bytesSent) || bytesSent <= lastBytesSent) return;
        lastBytesSent = bytesSent;
        if (reportProgress && opts.sizeBytes !== undefined) {
          try { reportProgress(Math.min(bytesSent, opts.sizeBytes), opts.sizeBytes); } catch {}
        }
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = (!backgroundManaged || isAppActive()) ? setTimeout(expire, idleTimeoutMs) : undefined;
        if (probingPrimary && (!backgroundManaged || isAppActive())) {
          const elapsedMs = Date.now() - attemptStartedAt;
          const fullySent = opts.sizeBytes !== undefined && bytesSent >= opts.sizeBytes;
          if (!fullySent && elapsedMs >= DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS && isSlowDirectUpload(bytesSent, elapsedMs)) {
            expire();
          }
        }
      };
      let result: { status: number; body?: string };
      try {
        result = await Promise.race([
          send(url, controller.signal, onProgress, transferId).then((value) => {
            if (terminalFailure && value.status >= 200 && value.status < 300) opts.onLateSuccess?.();
            return value;
          }),
          interrupted,
        ]);
      } catch (error) {
        if (opts.signal?.aborted) throw new Error(uploadAbortedMessage());
        if (timedOutByProbe) primaryProbeAborted = true;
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
        if (timer) clearTimeout(timer);
        if (idleTimer) clearTimeout(idleTimer);
        if (slowProbeTimer) clearTimeout(slowProbeTimer);
        appStateSub?.remove();
        opts.signal?.removeEventListener('abort', cancel);
      }
      if (result.status >= 200 && result.status < 300) {
        const elapsedMs = Math.max(0, Date.now() - attemptStartedAt);
        if (viaAccelerate) {
          if (attempt > 0) {
            opts.mediaRoute?.preferAccelerate();
            mobileDebugLog('info', 'device-link', 'attachment upload recovered via accelerate route');
          } else {
            opts.mediaRoute?.noteAccelerateHealthy();
          }
        } else if (attempt > 0) {
          opts.mediaRoute?.notePrimaryHealthy();
        } else if (opts.sizeBytes !== undefined) {
          opts.mediaRoute?.notePrimaryUploadOutcome(opts.sizeBytes, elapsedMs, hasAccelerate);
        } else {
          opts.mediaRoute?.notePrimaryHealthy();
        }
        return;
      }
      if (viaAccelerate) {
        opts.mediaRoute?.clearAccelerate();
        if (primaryProbeAborted && attempt + 1 === plan.length) {
          plan.push({ viaAccelerate: false, probingPrimary: false });
        }
      }
      if (result.status !== 0) {
        const code = extractOssErrorCode(result.body);
        const retryableHttp = result.status === 408 || result.status === 429 || result.status >= 500;
        const message = i18n.t('composer.upload.failedHttp', {
          status: result.status, code: code ? ` (${code})` : '',
        });
        if (retryableHttp) {
          lastError = createRetryableUploadError(message, 'UPLOAD_RETRYABLE_HTTP', undefined, result.status);
        } else {
          const nonRetryableError = new Error(message) as Error & { status?: number };
          nonRetryableError.status = result.status;
          lastError = nonRetryableError;
        }
        const fallbackFromAccelerate = viaAccelerate && attempt + 1 < plan.length;
        if (!retryableHttp && !fallbackFromAccelerate) throw lastError;
      }
      if (attempt + 1 < plan.length) {
        if (opts.restartProgress) reportProgress = opts.restartProgress();
        const nextViaAccelerate = plan[attempt + 1]!.viaAccelerate;
        if (nextViaAccelerate === viaAccelerate) {
          await new Promise<void>((resolve) => setTimeout(resolve, PUT_RETRY_DELAY_MS));
        }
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
  opts: UploadRecoveryOptions & {
    signedHeaders?: Readonly<Record<string, string>>;
    onTransferAttempt?: (transferId: string) => Promise<void> | void;
  } = {},
): Promise<void> {
  const uploadFile = deps.uploadFile ?? uploadFileNative;
  const backgroundManaged = opts.backgroundManaged ?? (!deps.uploadFile && isNativeBackgroundUploadSupported());
  const headers = opts.signedHeaders ? { ...opts.signedHeaders } : buildMobileAttachmentUploadHeaders(mimeType);
  let previousTransferId: string | undefined;
  const onTransferAttempt = opts.onTransferAttempt;
  await putAttachmentWithRecovery(
    putUrl,
    (url, signal, onProgress, transferId) => uploadFile(url, fileUri, headers, {
      signal,
      onProgress,
      ...(transferId ? { transferId, persistResult: true } : {}),
    }),
    { ...opts, backgroundManaged },
    true,
    onTransferAttempt ? async () => {
      const transferId = createBackgroundUploadTransferId();
      await onTransferAttempt(transferId);
      if (previousTransferId) await acknowledgeNativeBackgroundUpload(previousTransferId);
      previousTransferId = transferId;
      return transferId;
    } : undefined,
  );
}

function summarizeTransportError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split('\n')[0] ?? raw;
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
}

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
  const owner = getMobileAuthOwner();
  const route = getSelfHostedRelayRouteGeneration();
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
  const mediaBase = options.sharedTaskId ? getOfficialDeviceLinkApiBaseUrl() : DEVICE_LINK_API_BASE_URL;
  const sha256Promise = sha256MobileAttachmentBody(body, candidate.size);
  const [sha256, presigned] = await hashAndPresignAttachment(
    sha256Promise,
    candidate,
    options,
    prepared,
    owner,
    route,
  );
  await putMobileAttachmentUpload(presigned.putUrl, body, candidate.mimeType, options.deps, {
    accelerateUrl: presigned.accelerateUrl,
    assertCurrent: prepared,
    sizeBytes: candidate.size,
    mediaRoute: mobileAgentNetMediaRoute(mediaBase),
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

function isDirectPeerAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError'
    || error.message === 'FILE_PEER_CANCELLED'
    || error.message === 'AGENT_NET_OWNER_CHANGED'
    || error.message === 'MEDIA_CANCELLED';
}

interface FileUploadOptions {
  token: string | null;
  sharedTaskId?: string;
  deviceId?: string;
  id?: string;
  deps?: UploadDeps;
  signal?: AbortSignal;
  isActive?: () => boolean;
  onProgress?: (loaded: number, total: number) => void;
  restartProgress?: () => (loaded: number, total: number) => void;
  pendingTransfer?: MobileAttachmentOssPendingTransfer;
  timing?: AttachmentUploadTiming;
  onPreparationProgress?: (hashedBytes?: number) => void;
  onPendingTransfer?: (transfer: MobileAttachmentOssPendingTransfer | null) => Promise<void> | void;
}

function isMediaNetworkError(error: unknown) {
  const failure = error as { status?: number; code?: string } | null;
  return failure?.status === 0 && (failure.code === 'AGENT_NET_REQUEST_TIMEOUT' || failure.code === 'AGENT_NET_NETWORK_ERROR');
}

export async function uploadMobileAttachmentFromFile(
  candidate: MobileAttachmentUploadCandidate,
  fileUri: string,
  options: FileUploadOptions,
): Promise<RemoteSerializedAttachment> {
  assertMobileDocumentSize(candidate.size);
  const activity = options.deviceId ? prepareFileUploadActivity(candidate.size, options.signal) : undefined;
  activity?.start();
  try {
    return await uploadFileWithActivity(candidate, fileUri, options, activity);
  } finally {
    activity?.finish(false);
  }
}

async function uploadFileWithActivity(
  candidate: MobileAttachmentUploadCandidate,
  fileUri: string,
  options: FileUploadOptions,
  activity: ReturnType<typeof prepareFileUploadActivity>,
): Promise<RemoteSerializedAttachment> {
  const owner = getMobileAuthOwner();
  const route = getSelfHostedRelayRouteGeneration();
  const isActive = () => !!owner.accountKey && isMobileAuthOwnerCurrent(owner)
    && !options.signal?.aborted && (options.isActive?.() ?? true);
  const device = options.deviceId;
  const peerCandidate = !!device && !options.sharedTaskId && !isScopedPeer(device);
  const trackScope = activity && peerCandidate;
  const revocation = trackScope ? revokedDevicesStore.getRevocationToken(device) : undefined;
  let peerScopeCurrent: (() => boolean) | undefined;
  const assertCurrent = () => {
    if (!isActive()) throw new Error('AGENT_NET_OWNER_CHANGED');
    if (trackScope && (revokedDevicesStore.has(device) || revokedDevicesStore.getRevocationToken(device) !== revocation
      || peerScopeCurrent?.() === false)) throw new Error('FILE_PEER_CANCELLED');
  };
  let reportProgress = activity?.track(options.onProgress) ?? options.onProgress;
  const restartProgress = () => {
    const next = options.restartProgress?.() ?? options.onProgress;
    reportProgress = activity?.track(next) ?? next;
  };
  const prepared = await prepareMobileAgentNetMedia({ deviceId: options.deviceId, signal: options.signal, assertCurrent });
  prepared();
  if (
    !isWithinMobileOssAttachmentLimit(candidate.size) &&
    !canUploadEncryptedMobileMedia(options.deviceId) &&
    !(peerCandidate && await canMobilePeerUpload(options.deviceId!, candidate.size))
  ) {
    assertMobileOssAttachmentSize(candidate.size);
  }
  const { timing } = options;
  const startTransfer = (route: 'peer' | 'encrypted' | 'oss') => {
    if (route === 'oss') activity?.finish(false);
    options.onPreparationProgress?.();
    if (!timing) return;
    timing.transfer = { route, startedAt: performance.now() };
    mobileDebugLog('debug', 'files', 'attachment transfer', { trace: timing.trace, route });
  };
  const snapshotStarted = performance.now();
  const snapshot = options.deps?.snapshotFile
    ? await options.deps.snapshotFile(fileUri)
    : options.deps?.readFileChunk
      ? { uri: fileUri, size: candidate.size }
      : await snapshotMobileAttachmentFile(fileUri);
  options.onPreparationProgress?.();
  if (timing) mobileDebugLog('debug', 'files', 'attachment snapshot', {
    trace: timing.trace, ms: Math.round(performance.now() - snapshotStarted),
  });
  const retain = async (attachment: RemoteSerializedAttachment) => {
    activity?.finish(true);
    if (attachment.category === 'image' && isActive()) {
      try {
        if (options.deps?.retainImage) {
          await options.deps.retainImage(attachment.url ?? attachment.path, snapshot.uri);
        } else {
          const { registerSentAttachmentThumb } = await import('@/session/sentAttachmentThumbStore');
          await registerSentAttachmentThumb(attachment.url ?? attachment.path, snapshot.uri, undefined, isActive);
        }
      } catch { }
    }
    return attachment;
  };
  try {
    if (snapshot.size !== candidate.size) {
      throw new Error(`Attachment size changed: expected ${candidate.size}, actual ${snapshot.size}`);
    }
    const assertDirectEncryptedCurrent = () => {
      prepared();
      if (route !== getSelfHostedRelayRouteGeneration()) {
        throw new Error('AGENT_NET_OWNER_CHANGED');
      }
      assertCurrent();
    };
    const hashSnapshot = async (signal = options.signal) => {
      const started = performance.now();
      const hash = await sha256MobileAttachmentFile(snapshot.uri, candidate.size, {
        readChunk: options.deps?.readFileChunk,
        openFile: options.deps?.openFile,
        onProgress: options.onPreparationProgress,
        signal,
      });
      if (timing) mobileDebugLog('debug', 'files', 'attachment digest', {
        trace: timing.trace, ms: Math.round(performance.now() - started),
      });
      return hash;
    };
    const recover = async (transport: 'peer' | 'encrypted') => {
      if (!activity || !peerCandidate || !isActive()) return false;
      assertDirectEncryptedCurrent();
      if (!await activity.waitForRecovery()) return false;
      assertDirectEncryptedCurrent();
      if (transport === 'peer') {
        await waitForMobilePeerUpload(BACKGROUND_TRANSITION_TIMEOUT_MS, options.signal);
        assertDirectEncryptedCurrent();
        if (!canAttemptMobilePeerUpload(device, candidate.size)) return false;
      }
      restartProgress();
      return true;
    };
    const uploadPeer = async (sha256: string, mode: 'direct' | 'agentNet' | 'legacy') => {
      const send = () => {
        startTransfer('peer');
        return tryMobilePeerUpload(
          options.deviceId!,
          snapshot.uri,
          { size: candidate.size, sha256, mimeType: candidate.mimeType, originalName: candidate.name },
          options.signal,
          reportProgress,
          {
            ...(mode === 'direct' ? { requireDirectStream: true } : mode === 'agentNet' ? { requireAgentNetStream: true } : {}),
            trace: timing?.trace,
            assertCurrent: assertDirectEncryptedCurrent,
            ...(trackScope ? { onScopeCheck: (check: () => boolean) => { peerScopeCurrent = check; } } : {}),
          },
        );
      };
      let peerRef: string | null;
      try {
        peerRef = await send();
      } catch (error) {
        if (!(error instanceof Error) || !['FILE_PEER_TIMEOUT', 'FILE_PEER_UNAVAILABLE', 'FILE_PEER_CLOSED',
          'FILE_PEER_RESET', 'FILE_PEER_CANCELLED'].includes(error.message)
          || (error.message === 'FILE_PEER_CANCELLED' && !peerScopeCurrent)
          || !await recover('peer')) throw error;
        if (mode === 'legacy') assertMobileLegacyMediaAllowed();
        else if (!canUploadEncryptedMobileMedia(device)) throw error;
        return send();
      }
      if (!peerRef && mode === 'legacy' && !isWithinMobileOssAttachmentLimit(candidate.size) && await recover('peer')) {
        assertMobileLegacyMediaAllowed();
        return send();
      }
      return peerRef;
    };
    let snapshotHash: string | undefined;
    const uploadBySession = async (directOnly: boolean) => {
      const sha256 = snapshotHash ??= await hashSnapshot();
      assertDirectEncryptedCurrent();
      let peerRef: string | null;
      try {
        peerRef = await uploadPeer(sha256, directOnly ? 'direct' : 'agentNet');
      } catch (error) {
        if (!directOnly || options.signal?.aborted || isDirectPeerAbortError(error)) throw error;
        mobileDebugLog('warn', 'files', 'direct encrypted peer upload fallback', {
          error: summarizeTransportError(error),
        });
        peerRef = null;
      }
      assertDirectEncryptedCurrent();
      if (!peerRef) {
        restartProgress();
        return null;
      }
      const attachment = buildMobileUploadedAttachment({ ...candidate, sha256, peerRef, id: options.id });
      if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
      return retain(attachment);
    };
    const attemptDirectEncryptedPeer = peerCandidate
      && peerStreamTransport(options.deviceId!)
      && peerStreamPath(options.deviceId!) === 'direct'
      && canAttemptMobilePeerUpload(options.deviceId!, candidate.size)
      && canUploadEncryptedMobileMedia(options.deviceId);
    if (attemptDirectEncryptedPeer) {
      const attachment = await uploadBySession(true);
      if (attachment) return attachment;
    }
    let nativeEncryptedReadHandle: { offset: number | null; readBytes(length: number): Promise<Uint8Array>; close(): void } | undefined;
    let encrypted: { key: string; sha256: string } | null = null;
    let cloudFailure: unknown;
    const uploadEncrypted = () => tryUploadEncryptedMobileMedia({
      deviceId: options.deviceId,
      size: candidate.size, contentType: effectiveUploadMimeType(candidate.mimeType), signal: options.signal,
      assertCurrent,
      onProgress: reportProgress,
      read: async (offset, length) => {
        if (!options.deps?.readFileChunk && (options.deps?.openFile || snapshot.uri.startsWith('file://'))) {
          if (!nativeEncryptedReadHandle) {
            if (options.deps?.openFile) {
              nativeEncryptedReadHandle = await options.deps.openFile(snapshot.uri);
            } else {
              const { File } = await import('expo-file-system');
              nativeEncryptedReadHandle = new File(snapshot.uri).open();
            }
          }
          nativeEncryptedReadHandle.offset = offset;
          return await nativeEncryptedReadHandle.readBytes(length);
        }
        const base64 = options.deps?.readFileChunk ? await options.deps.readFileChunk(snapshot.uri, offset, length)
          : await (await import('expo-file-system/legacy')).readAsStringAsync(snapshot.uri, { encoding: 'base64', position: offset, length });
        return fromBase64Url(base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      },
    }, prepared, () => startTransfer('encrypted'));
    try {
      encrypted = await uploadEncrypted();
    } catch (error) {
      if (!isMediaNetworkError(error) || !peerCandidate) throw error;
      if (await recover('encrypted')) {
        if (!canUploadEncryptedMobileMedia(device)) throw error;
        encrypted = await uploadEncrypted();
        if (!encrypted) throw error;
      } else {
        if (candidate.size > SMALL_MEDIA_STREAM_FALLBACK_BYTES) throw error;
        cloudFailure = error;
      }
    } finally {
      try {
        nativeEncryptedReadHandle?.close();
      } catch {
      }
    }
    if (cloudFailure) {
      assertDirectEncryptedCurrent();
      const path = peerStreamPath(options.deviceId!);
      if (!path || (attemptDirectEncryptedPeer && path === 'direct') || !peerStreamTransport(options.deviceId!)
        || !canAttemptMobilePeerUpload(options.deviceId!, candidate.size)
        || !canUploadEncryptedMobileMedia(options.deviceId)) throw cloudFailure;
      restartProgress();
      const attachment = await uploadBySession(false);
      if (attachment) return attachment;
      throw cloudFailure;
    }
    if (encrypted) {
      const attachment = buildMobileUploadedAttachment({ ...candidate, id: options.id, ossKey: encrypted.key, sha256: encrypted.sha256 });
      if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
      return await retain(attachment);
    }
    if (
      options.pendingTransfer?.kind === 'oss'
      && options.pendingTransfer.key
      && options.pendingTransfer.sha256
      && !options.deps?.uploadFile
      && isNativeBackgroundUploadSupported()
    ) {
      const pending = options.pendingTransfer;
      const query = await getNativeBackgroundUploadResult(pending.transferId);
      let recoveredOk = query.state === 'completed'
        && typeof query.status === 'number'
        && query.status >= 200
        && query.status < 300
        && !query.errorCode;
      if (!recoveredOk && query.state === 'active') {
        try {
          const attached = await attachNativeBackgroundUpload(pending.transferId, {
            signal: options.signal,
            onProgress: (bytesSent) => {
              if (options.onProgress) options.onProgress(Math.min(bytesSent, candidate.size), candidate.size);
            },
          });
          recoveredOk = !!attached && attached.status >= 200 && attached.status < 300;
        } catch (error) {
          if (options.signal?.aborted) throw new Error(uploadAbortedMessage());
          recoveredOk = false;
        }
      }
      prepared();
      if (recoveredOk) {
        const recoveredAttachment = buildMobileUploadedAttachment({
          id: options.id,
          ossKey: pending.key!,
          name: candidate.name,
          size: candidate.size,
          sha256: pending.sha256!,
          mimeType: candidate.mimeType,
        });
        if (recoveredAttachment) return await retain(recoveredAttachment);
      }
      await options.onPendingTransfer?.(null);
      await acknowledgeNativeBackgroundUpload(pending.transferId);
    }
    const mediaBase = options.sharedTaskId ? getOfficialDeviceLinkApiBaseUrl() : DEVICE_LINK_API_BASE_URL;
    const attemptPeer = peerCandidate && canAttemptMobilePeerUpload(options.deviceId!, candidate.size);
    let sha256: string;
    let presigned: MobileAttachmentPresignResult;
    if (attemptPeer) {
      sha256 = await hashSnapshot();
      prepared();
      const peerRef = await uploadPeer(sha256, 'legacy');
      assertDirectEncryptedCurrent();
      if (peerRef) {
        const attachment = buildMobileUploadedAttachment({ ...candidate, sha256, peerRef, id: options.id });
        if (!attachment) throw new Error(i18n.t('composer.upload.noFileRead'));
        return await retain(attachment);
      }
      restartProgress();
      assertMobileOssAttachmentSize(candidate.size);
      presigned = await presignMobileAttachmentUpload(candidate, options, prepared);
    } else {
      assertMobileOssAttachmentSize(candidate.size);
      const hashAbort = new AbortController();
      const forwardAbort = () => hashAbort.abort();
      if (options.signal?.aborted) hashAbort.abort();
      else options.signal?.addEventListener('abort', forwardAbort, { once: true });
      const sha256Promise = hashSnapshot(hashAbort.signal);
      try {
        [sha256, presigned] = await hashAndPresignAttachment(
          sha256Promise,
          candidate,
          options,
          prepared,
          owner,
          route,
          () => hashAbort.abort(),
        );
      } finally {
        options.signal?.removeEventListener('abort', forwardAbort);
        await sha256Promise.catch(() => undefined);
      }
    }
    const discard = async () => {
      if (isMobileAuthOwnerCurrent(owner) && route === getSelfHostedRelayRouteGeneration()) {
        await deleteMobileAttachmentUpload(presigned.key, options).catch(() => undefined);
      }
    };
    let persistedTransferId: string | undefined;
    const onPendingTransfer = options.onPendingTransfer;
    const onTransferAttempt = onPendingTransfer && !options.deps?.uploadFile && isNativeBackgroundUploadSupported()
      ? async (transferId: string) => {
        await onPendingTransfer({
          transferId,
          kind: 'oss',
          key: presigned.key,
          sha256,
          mimeType: effectiveUploadMimeType(candidate.mimeType),
          expiresAt: presigned.expiresAt,
        });
        persistedTransferId = transferId;
      }
      : undefined;
    try {
      startTransfer('oss');
      await putMobileAttachmentUploadFromFile(
        presigned.putUrl,
        snapshot.uri,
        candidate.mimeType,
        options.deps,
        {
          signal: options.signal,
          assertCurrent: prepared,
          accelerateUrl: presigned.accelerateUrl,
          sizeBytes: candidate.size,
          mediaRoute: mobileAgentNetMediaRoute(mediaBase),
          onProgress: reportProgress,
          restartProgress: options.restartProgress,
          onLateSuccess: () => { void discard(); },
          onTransferAttempt,
        },
      );
    } catch (error) {
      if (persistedTransferId) {
        await acknowledgeNativeBackgroundUpload(persistedTransferId);
        await options.onPendingTransfer?.(null);
      }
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
  const sourceInfo = await FileSystem.getInfoAsync(uri).catch(() => null);
  if (sourceInfo && 'isDirectory' in sourceInfo && sourceInfo.isDirectory) {
    const dirError = new Error(i18n.t('composer.upload.noFileRead')) as Error & { code?: string };
    dirError.code = 'ATTACHMENT_IS_DIRECTORY';
    throw dirError;
  }
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error(i18n.t('composer.upload.snapshotFailedNoCacheDir'));
  const snapshotUri = `${dir}device-link-upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const cleanup = () => FileSystem.deleteAsync(snapshotUri, { idempotent: true });
  try {
    await FileSystem.copyAsync({ from: uri, to: snapshotUri });
    const info = await FileSystem.getInfoAsync(snapshotUri);
    if (!info.exists || info.isDirectory || typeof info.size !== 'number') {
      throw new Error(i18n.t('composer.upload.snapshotFailed'));
    }
    return { uri: snapshotUri, size: info.size, cleanup };
  } catch (cause) {
    await cleanup().catch(() => undefined);
    throw new AttachmentCopyError(i18n.t('composer.upload.copyFailed'), { cause });
  }
}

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
  let accelerateUrl: string | undefined;
  if (typeof value.accelerateUrl === 'string' && value.accelerateUrl !== value.putUrl) {
    try {
      const parsed = new URL(value.accelerateUrl);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        accelerateUrl = value.accelerateUrl;
      }
    } catch { }
  }
  return {
    putUrl: value.putUrl,
    key: value.key,
    expiresAt: typeof value.expiresAt === 'string' ? value.expiresAt : '',
    ...(accelerateUrl ? { accelerateUrl } : {}),
  };
}
