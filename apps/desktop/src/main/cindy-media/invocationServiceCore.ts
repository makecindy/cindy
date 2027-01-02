import { GatewayConnectionError, type resolveGatewayConnectionWith } from '../model-access/gatewayConnectionCore.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isByokProviderId, isProviderVideoApi, type AgentKind, type MediaCapability } from '@cindy/model-providers';
import type { CindyMediaToolRequest } from 'cindy-tools';
import { getSharedMcpJsonSchemaValidator } from 'cindy-tools/json-schema-validator';
import type {
  MediaAsyncPollGuide,
  MediaErrorRule,
  MediaInvocationBinding,
  MediaLocalMediaInput,
  MediaMultipartFileGuide,
  PreparedMediaInvocationGuide,
  MediaResultExtractor,
  MediaResultFilter,
  MediaResultItemField,
  MediaResultKind,
  ResolvedMediaInvocationGuide,
} from '../../shared/mediaInvocation.js';
import { normalizeImageParameters, type ImageParameters } from './imageParameters.js';
import { isGuideDeclaredOnlyCapability } from './mediaCapabilities.js';
import { isVideoBudgetExceeded, VIDEO_BUDGET_EXCEEDED } from './videoBudgetError.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { createLogger } from '../logger.js';
import type { ServerApiError } from '../serverApiClient.js';
import { getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { mediaUsageTokens, type ByokMediaValueInput } from '../usage/byokMediaValueCore.js';
import { describeErrorChain } from '../utils/errorChain.js';
import type { createOutboundTransport } from '../maker-host/outbound-fetch.js';
import type { GatewayMediaBillingInput, GatewayMediaBillingRecorder, GatewayVideoBillingTarget } from '../usage/gatewayMediaBillingCore.js';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from '../usage/gatewayVideoSettlementHeader.js';
import { videoSettlementBinding, videoSettlementTask, type VideoSettlementObserver } from '../usage/gatewayVideoSettlementObservation.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { createGeminiImageChannel } from '../cindy-brain/geminiImageClient.js';
import { decodeImageResponse } from '../cindy-brain/imageChannelRegistry.js';
import type * as mediaModels from '../model-access/mediaModelsCore.js';
import type { BlobSource, createBlobStore } from './blobStore.js';
import type { createMediaIngest } from './ingestCore.js';
import { resolveImageResultUrl } from './imageResultUrl.js';
import { MediaDownloadError, type downloadMediaResultWith, type MediaDownloadContext } from './mediaDownloadCore.js';
import { mediaErrorForLog, mediaErrorStackForLog, mediaRequestParamsForLog, mediaRequestUrlForLog } from './mediaRequestLog.js';
import {
  isCanonicalBase64,
  normalizeBase64Payload,
  parseBase64DataUrl,
  parseDataUrl,
  replaceInlineBase64DataUrls,
} from './dataUrl.js';
import {
  invokeProviderMedia,
  resolveProviderMediaModel,
  resolveProviderVideoConnection,
  resolveProviderHttpConnection,
  isMediaUrlWithinBase,
  isProviderMediaModelPaused,
  providerMediaGuideProtocol,
  type ProviderMediaRuntimeModel,
  type ProviderVideoConnection,
} from './providerMediaRuntime.js';
import { happyWanTokenPlanRoute, validateCustomVideoBody, videoRelayResultHosts } from './customVideoProtocol.js';
import type * as videoTaskContent from './videoTaskContent.js';
import { sniffMediaMime, additionalMp3BytesNeeded } from './sniffMediaMime.js';
import { DECLARED_SVG_PROBE_BYTES, isSvg, SVG_MIME } from './svgDocument.js';
import { mimeOf } from '../device-link/mediaMime.js';
import type { LocalMediaPathAuthInput } from './localPathAccessCore.js';
import { generateSharedImage } from './sharedImageClient.js';
import { SharedImageFailure } from './sharedImageFailure.js';
import { invokeSharedImageSource, resolveSharedImageSource } from './sharedImageCatalog.js';
import {
  countMediaInvocations,
  createMediaInvocation,
  getMediaInvocation,
  pruneMediaInvocations,
  readMediaInvocationReceipt,
  recoverInterruptedMediaInvocations,
  serializeMediaInvocationReceipt,
  touchMediaInvocationBlobs,
  transitionMediaInvocation,
  type MediaInvocationReceipt,
  type MediaValueTarget,
  type StoredMediaInvocation,
} from './mediaInvocationStore.js';

type ResolveImageCacheRef = (url: string) => { absPath: string; mimeType: string };

export interface MediaInvocationRuntime {
  auth: {
    getAuthState(): {
      mode: 'signed-out' | 'local' | 'cloud';
      user: { id: string } | null;
      dataOwnerId: string | null;
      ownerGeneration: number;
    };
    getActiveAuthRealm(): string;
  };
  resolveGatewayConnection(providerId: string): ReturnType<typeof resolveGatewayConnectionWith>;
  ServerApiError: typeof ServerApiError;
  outboundFetch: ReturnType<typeof createOutboundTransport>['outboundFetch'];
  mediaModels: Pick<typeof mediaModels,
    | 'fetchMediaInvocationGuide'
    | 'getMediaGuide'
    | 'listAvailableMediaModels'
    | 'listExecutableMediaModels'
    | 'MediaGuideCompatibilityError'
    | 'MediaModelCatalogError'>;
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'readFile' | 'resolveSafe' | 'supportedMime'>;
  imageCache: { resolveSafe: ResolveImageCacheRef };
  videoCache: { resolveSafe: ResolveImageCacheRef } | null;
  localPathAccess: {
    authorize(input: LocalMediaPathAuthInput, db: DbClient): Promise<boolean>;
    resolveImageCache: ResolveImageCacheRef;
    parseSessionImageUrl(url: string): { sessionId: string; filename: string } | null;
    isReservedImageUrl(url: string): boolean;
    verifyContainedFile(
      absPath: string,
      kind: 'blob' | 'image-cache' | 'video-cache',
      url: string,
    ): Promise<boolean>;
  };
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  renderSvgPreview(absPath: string): Promise<Buffer | null>;
  downloadMediaResult(input: Parameters<typeof downloadMediaResultWith>[1]): ReturnType<typeof downloadMediaResultWith>;
  videoTaskContent: Pick<typeof videoTaskContent, 'fetchVideoTaskContent' | 'isVideoTaskContentRef' | 'videoTaskContentUrl'> | null;
  prepareGatewayMediaBilling(input: GatewayMediaBillingInput): Promise<GatewayMediaBillingRecorder>;
  byokMediaValue: {
    captureTurn(db: DbClient, sessionId: string): Promise<{ clientId: string } | null>;
    record(input: ByokMediaValueInput): Promise<void>;
  };
}

let installedRuntime: MediaInvocationRuntime | null = null;

export function configureMediaInvocationRuntime(next: MediaInvocationRuntime): void {
  installedRuntime = next;
}

function runtime(): MediaInvocationRuntime {
  if (!installedRuntime) throw new MediaInvocationError('CONNECTION_UNAVAILABLE', '媒体调用尚未就绪');
  return installedRuntime;
}

function videoRuntime() {
  const current = runtime();
  if (!current.videoTaskContent || !current.videoCache) {
    throw new MediaInvocationError('UNSUPPORTED_CAPABILITY', '当前运行环境不支持视频媒体结果');
  }
  return { videoTaskContent: current.videoTaskContent, videoCache: current.videoCache };
}

const log = createLogger('cindyMediaInvocation');
const INVOCATION_TTL_MS = 6 * 60 * 60 * 1_000;
const PREPARED_INVOCATION_TTL_MS = 5 * 60 * 1_000;
const MAX_INVOCATIONS = 128;
const MAX_LOCAL_MEDIA_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_RESULT_BYTES = 32 * 1024 * 1024;
const SVG_DELIVERY_HINT = 'svg_urls 是 SVG 原文件，把它交给用户：用 resolve_local_path 取得路径，复制到任务目录并起一个好认的 .svg 文件名，再用 deliver_files 交付。';
const SVG_EMBEDDABLE_HINT = SVG_DELIVERY_HINT + 'xdt_image_urls 是预览图，在最终回复中只嵌入预览图一次。取不到路径，或任务目录在另一台电脑上（SSH 任务）时，改为嵌入 svg_urls 的地址，用户可以从图片另存原文件。';
const SVG_NOT_EMBEDDABLE_HINT = SVG_DELIVERY_HINT + '有 SVG 渲染不出预览图，直接显示可能让界面卡住，所以不要在回复中嵌入 svg_urls 的地址。有 xdt_image_urls 时只嵌入它们一次；告诉用户哪些没有预览图，文件可能很复杂，打开会比较慢。取不到路径，或任务目录在另一台电脑上（SSH 任务）时，如实说明原文件已保存，但在这个任务里交付不了。';
const SVG_REFERENCE_MESSAGE = 'SVG 不能作为参考图，请改用同一次生成返回的预览图';
const MAX_AUDIO_RESULT_BYTES = 128 * 1024 * 1024;
const MAX_VIDEO_RESULT_BYTES = 256 * 1024 * 1024;
const MAX_MEDIA_RESULTS = 16;
const MAX_LOCAL_MEDIA_INPUTS = 32;
const MAX_LOCAL_MEDIA_INPUT_TOTAL_BYTES = 128 * 1024 * 1024;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const RESULT_ITEM_TEXT = /^[A-Za-z0-9._:+=-]{1,256}$/;

interface MediaConnection {
  baseUrl: string;
  apiKey: string;
  pathPrefix?: string;
  videoRoute?: ReturnType<typeof happyWanTokenPlanRoute>;
  headers?: Record<string, string>;
  assertCurrent?(): void;
  beforeSubmit?(): void;
  requestModelId?: string;
  onAuthRejected?(failure: { status: number; body: string }): Promise<unknown>;
  onUnauthorized?(): void;
}

class MediaInvocationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly outcomeUnknown = false,
    readonly httpStatus?: number,
    readonly pollRetryable?: boolean,
  ) {
    super(message);
    this.name = 'MediaInvocationError';
  }
}

class MediaUpstreamFailure extends MediaInvocationError {
  constructor(code: 'UPSTREAM_REJECTED' | 'UPSTREAM_TASK_FAILED', message: string, httpStatus: number, readonly payload: unknown) {
    super(code, message, false, httpStatus);
    this.name = 'MediaUpstreamFailure';
  }
}

const recoveredDatabases = new WeakSet<DbClient>();
const activeInvocations = new Set<string>();

interface MediaAuthScope {
  owner: string;
  dbOwnerId: string;
  generation: number;
  db?: DbClient;
  downloadContext?: MediaDownloadContext;
  assertSourceCurrent?(): void;
  taskContent?: {
    connection: ProviderVideoConnection;
    taskId: string;
    contentPath?: string;
    resultHosts?: string[];
    videoRoute?: MediaConnection['videoRoute'];
    observeBilling?: (projection: GatewayVideoBillingProjection) => Promise<void>;
  };
}

function currentAuthScope(downloadContext?: MediaDownloadContext): MediaAuthScope {
  const state = runtime().auth.getAuthState();
  const userId = state.user?.id ?? null;
  const dbOwnerId = state.dataOwnerId;
  if (!dbOwnerId || (state.mode !== 'local' && !userId) || state.mode === 'signed-out') {
    throw new MediaInvocationError('CONNECTION_UNAVAILABLE', '当前没有可用的 Cindy 登录态');
  }
  return {
    owner: state.mode === 'local'
      ? `local:${dbOwnerId}`
      : `${runtime().auth.getActiveAuthRealm()}:${userId}`,
    dbOwnerId,
    generation: state.ownerGeneration,
    downloadContext,
  };
}

function assertLedgerAuthority(scope: MediaAuthScope, expectedOwner = scope.owner): void {
  scope.downloadContext?.assertProfileWritable?.();
  scope.downloadContext?.assertLedgerWritable?.();
  const current = currentAuthScope();
  if (
    current.owner !== expectedOwner ||
    current.dbOwnerId !== scope.dbOwnerId ||
    current.generation !== scope.generation
  ) {
    throw new MediaInvocationError(
      'ACCOUNT_CHANGED',
      '媒体调用期间 Cindy 账号发生变化，请在当前账号下重新准备',
    );
  }
  const dbOwnerId = getCurrentDbClientUserId();
  if (dbOwnerId !== scope.dbOwnerId) {
    throw new MediaInvocationError(
      dbOwnerId ? 'ACCOUNT_CHANGED' : 'CONNECTION_UNAVAILABLE',
      dbOwnerId ? '媒体调用期间 Cindy 账号发生变化' : '当前账号的本地数据尚未就绪',
    );
  }
  if (scope.db && getDbClient() !== scope.db) {
    throw new MediaInvocationError(
      'ACCOUNT_CHANGED',
      '媒体调用期间 Cindy 账号发生变化，请在当前账号下重新准备',
    );
  }
}

function assertAuthScope(scope: MediaAuthScope, expectedOwner = scope.owner): void {
  scope.downloadContext?.assertActive();
  scope.assertSourceCurrent?.();
  assertLedgerAuthority(scope, expectedOwner);
}

function ledgerFence(scope: MediaAuthScope, owner = scope.owner): () => void {
  return () => assertLedgerAuthority(scope, owner);
}

function activeFence(scope: MediaAuthScope, owner = scope.owner): () => void {
  return () => assertAuthScope(scope, owner);
}

function ledgerAuthorityLost(scope: MediaAuthScope, owner = scope.owner): boolean {
  try {
    assertLedgerAuthority(scope, owner);
    return false;
  } catch {
    return true;
  }
}

function ledgerAuthorityLostResult(invocationId: string): Record<string, unknown> {
  return failure(
    'ACCOUNT_CHANGED',
    '媒体请求已发出，但账号、本地数据或资料写权在结果返回前已变化；本地未保存结果，请在原账号下查询，不要重提',
    false,
    { outcomeKnown: false, invocation_id: invocationId },
  );
}

const RECEIPT_BLOB_STAT_CODES = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'ENOTDIR',
  'ELOOP',
  'ENAMETOOLONG',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'EROFS',
]);

const RECEIPT_SQLITE_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_FULL',
  'SQLITE_READONLY',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
  'SQLITE_CONSTRAINT',
  'SQLITE_TOOBIG',
]);

function receiptBlobStatDiagnosticCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && RECEIPT_BLOB_STAT_CODES.has(code)) return code;
  if (error instanceof MediaInvocationError || error instanceof MediaDownloadError) return error.code;
  return 'BLOB_STAT_FAILED';
}

function receiptDiagnosticCode(error: unknown): string {
  if (error instanceof MediaInvocationError || error instanceof MediaDownloadError) {
    return error.code;
  }
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (RECEIPT_SQLITE_CODES.has(code)) return code;
      if (code.startsWith('SQLITE_')) return 'SQLITE_ERROR';
    }
    current = (current as { cause?: unknown }).cause;
  }
  if (error instanceof TypeError) return 'TYPE_ERROR';
  if (error instanceof RangeError) return 'RANGE_ERROR';
  if (error instanceof SyntaxError) return 'SYNTAX_ERROR';
  return 'UNEXPECTED_ERROR';
}

async function rollbackUnsubmittedInvocation(
  invocation: StoredMediaInvocation,
  scope: MediaAuthScope,
  db: DbClient,
  error: unknown,
): Promise<Record<string, unknown>> {
  if (ledgerAuthorityLost(scope, invocation.owner)) {
    throw error;
  }
  let restored = false;
  try {
    restored = await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: 'prepared',
      },
      db,
      ledgerFence(scope, invocation.owner),
    );
  } catch (rollbackError) {
    if (!ledgerAuthorityLost(scope, invocation.owner)) {
      log.warn('rollback unsubmitted media invocation failed', {
        invocationId: invocation.id,
        stage: 'restore_prepared',
        error: mediaErrorForLog(describeErrorChain(rollbackError)),
      });
    }
  }
  if (error instanceof MediaDownloadError) {
    if (restored) {
      return failure(
        'REQUEST_CANCELLED',
        '当前任务已停止，本次生成未发出；同一 invocation_id 可直接再次 request',
        true,
        { outcomeKnown: true, invocation_id: invocation.id },
      );
    }
    let markedFailed = false;
    let fallbackThrew = false;
    try {
      markedFailed = await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'submitting',
          to: 'failed',
        },
        db,
        ledgerFence(scope, invocation.owner),
      );
    } catch (fallbackError) {
      fallbackThrew = true;
      if (!ledgerAuthorityLost(scope, invocation.owner)) {
        log.warn('rollback unsubmitted media invocation failed', {
          invocationId: invocation.id,
          stage: 'mark_failed',
          error: mediaErrorForLog(describeErrorChain(fallbackError)),
        });
      }
    }
    if (!markedFailed && !fallbackThrew && !ledgerAuthorityLost(scope, invocation.owner)) {
      log.warn('rollback unsubmitted media invocation left submitting', {
        invocationId: invocation.id,
        stage: 'mark_failed_unapplied',
      });
    }
    return failure(
      'REQUEST_CANCELLED',
      '当前任务已停止，本次生成未发出，请重新 prepare',
      false,
      { outcomeKnown: true, invocation_id: invocation.id },
    );
  }
  throw error;
}

function captureMediaDb(scope: MediaAuthScope): DbClient {
  assertAuthScope(scope);
  const db = getDbClient();
  scope.db = db;
  assertAuthScope(scope);
  return db;
}

async function ensureOwnerRecovered(scope: MediaAuthScope, db: DbClient): Promise<void> {
  if (recoveredDatabases.has(db)) return;
  recoveredDatabases.add(db);
  try {
    await recoverInterruptedMediaInvocations(scope.owner, db, ledgerFence(scope));
    assertAuthScope(scope);
  } catch (error) {
    recoveredDatabases.delete(db);
    throw error;
  }
}

async function pruneInvocations(scope: MediaAuthScope, db: DbClient): Promise<void> {
  const now = Date.now();
  await pruneMediaInvocations(
    {
      owner: scope.owner,
      preparedBefore: now - PREPARED_INVOCATION_TTL_MS,
      terminalBefore: now - INVOCATION_TTL_MS,
    },
    db,
    ledgerFence(scope),
  );
}

function failure(
  code: string,
  message: string,
  retryable = false,
  details: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ok: false, errorCode: code, message, retryable, ...details };
}

const MODEL_PAUSED_MESSAGE = '企业管理员已暂停这个型号接收新任务，本次生成未发出；暂停前提交的任务仍可按原调用查询和取回结果。请换用其他型号';

function pausedModelFailure(): Record<string, unknown> {
  return failure('MODEL_PAUSED', MODEL_PAUSED_MESSAGE, false, {
    outcomeKnown: true,
    allowedActions: ['choose_another_model', 'use_another_tool'],
  });
}

const GUIDE_FALLBACK_ACTIONS = [
  'get_or_complete_media_guide',
  'prepare_with_official_guide_if_outcome_known',
  'choose_another_model',
  'use_another_tool',
  'use_legacy_adapter_if_available',
] as const;

function submissionOutcomeUnknown(message: string, httpStatus?: number): Record<string, unknown> {
  return failure('SUBMISSION_OUTCOME_UNKNOWN', message, false, {
    outcomeKnown: false,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    allowedActions: [
      'wait_or_check_existing_task',
      'ask_user_before_new_submission',
    ],
  });
}

function isClientProviderInvocation(invocation: StoredMediaInvocation): boolean {
  return invocation.guide.binding.executor === 'provider-image';
}

function isClientVideoInvocation(invocation: StoredMediaInvocation): boolean {
  return invocation.guide.binding.executor === 'provider-video';
}

function usesProviderReceipt(invocation: StoredMediaInvocation): boolean {
  return invocation.guide.binding.executor === 'provider-http' || isClientVideoInvocation(invocation);
}

function connectionMatchesRevision(
  connection: Pick<ProviderVideoConnection, 'revision' | 'matchesRevision'> | undefined,
  targetRevision: string,
  persistedRevision: string,
): boolean {
  return persistedRevision === targetRevision || connection?.matchesRevision?.(persistedRevision) === true;
}

async function resolveInvocationConnection(invocation: StoredMediaInvocation): Promise<MediaConnection> {
  const binding = invocation.guide.binding;
  if (binding.executor !== 'provider-video' && binding.executor !== 'provider-http') return resolveConnection(binding.providerId);
  const connection = await (binding.executor === 'provider-http'
    ? resolveProviderHttpConnection(binding.providerId, invocation.modelId, invocation.capability, binding.sourceAgent)
    : resolveProviderVideoConnection(binding.providerId, invocation.modelId, binding.sourceAgent));
  if (!connection || !connectionMatchesRevision(connection, connection.revision, binding.connectionRevision)) {
    throw new MediaInvocationError('CONNECTION_CHANGED', '视频连接已改变，请恢复原连接后查询原任务；不要重新生成');
  }
  const assertCurrent = () => {
    try { connection.assertCurrent(); }
    catch { throw new MediaInvocationError('CONNECTION_CHANGED', '视频连接或账号已改变，本次操作已停止'); }
  };
  assertCurrent();
  const videoRoute = happyWanTokenPlanRoute(invocation.guide, connection.baseUrl);
  const baseUrl = videoRoute?.baseUrl ?? connection.baseUrl;
  return {
    ...connection, baseUrl, videoRoute, apiKey: '', pathPrefix: new URL(baseUrl).pathname.replace(/\/+$/, ''),
    assertCurrent,
    beforeSubmit: () => {
      const current = resolveProviderMediaModel(binding.providerId, invocation.modelId, invocation.capability);
      if (!current || (binding.sourceAgent &&
          !(current.sourceAgents ?? (current.sourceAgent ? [current.sourceAgent] : [])).includes(binding.sourceAgent)) ||
          ('guideProtocol' in binding && binding.guideProtocol !== undefined && current.guideProtocol !== binding.guideProtocol)) {
        if (isProviderMediaModelPaused(binding.providerId, invocation.modelId)) {
          throw new MediaInvocationError('MODEL_PAUSED', MODEL_PAUSED_MESSAGE);
        }
        throw new MediaInvocationError('MODEL_NOT_AVAILABLE', '该模型或来源已停用或不再支持本次能力，本次生成未发出');
      }
    },
  };
}

function resolveConnection(providerId: string): MediaConnection {
  try { return runtime().resolveGatewayConnection(providerId); }
  catch (error) {
    if (error instanceof GatewayConnectionError) throw new MediaInvocationError(error.code, error.message);
    throw error;
  }
}

function submitPath(guide: PreparedMediaInvocationGuide, connection: MediaConnection): string {
  if (connection.videoRoute) return connection.videoRoute.submitPath;
  const { path } = guide.request;
  if (guide.binding.executor !== 'provider-http' || guide.binding.guideSource !== 'official' ||
      !connection.pathPrefix?.endsWith('/v1')) return path;
  const [pathname] = path.split('?', 1);
  const versionInBase = (guide.capability === 'image.generate' && pathname === '/v1/images/generations') ||
    (guide.capability === 'image.edit' && pathname === '/v1/images/edits');
  return versionInBase ? path.slice('/v1'.length) : path;
}

function requestUrl(baseUrl: string, relativePath: string): string {
  const base = new URL(baseUrl);
  if (
    !relativePath.startsWith('/') ||
    relativePath.startsWith('//') ||
    relativePath.includes('://')
  ) {
    throw new MediaInvocationError('GUIDE_INVALID', '调用说明包含不安全的请求路径');
  }
  const resolved = new URL(relativePath, base.origin);
  if (resolved.origin !== base.origin) {
    throw new MediaInvocationError('GUIDE_INVALID', '调用说明的请求路径越出 Gateway origin');
  }
  return resolved.toString();
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    throw new MediaInvocationError('RESPONSE_TOO_LARGE', `上游响应超过 ${maxBytes} 字节限制`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new MediaInvocationError('RESPONSE_TOO_LARGE', `上游响应超过 ${maxBytes} 字节限制`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    size,
  );
}

function redactProviderMessage(message: string, managedHeaders: Record<string, string>): string {
  let redacted = message;
  const credentials = Object.values(managedHeaders)
    .flatMap((value) => [value, value.replace(/^Bearer\s+/i, '')])
    .filter(Boolean).sort((a, b) => b.length - a.length);
  for (const credential of credentials) redacted = redacted.replaceAll(credential, '[已脱敏凭证]');
  return replaceInlineBase64DataUrls(
    redacted,
    {
      caseInsensitive: true,
      headerPattern: /^[^\s,]{1,128}$/,
      maxHeaderLength: 128,
      payloadMode: 'loose-whitespace',
    },
    () => '[已脱敏 data URL]',
  )
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[已脱敏 URL]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}\b/gi, 'Bearer [已脱敏]')
    .replace(/\b[A-Za-z0-9+/_-]{80,}={0,2}\b/g, '[已脱敏长值]')
    .slice(0, 500);
}

function providerErrorMessage(buffer: Buffer, managedHeaders: Record<string, string>): string {
  const text = buffer.toString('utf8').slice(0, 2_000);
  try {
    const value = JSON.parse(text) as {
      error?: { message?: unknown };
      message?: unknown;
      msg?: unknown;
    };
    const message = value.error?.message ?? value.message ?? value.msg;
    if (typeof message !== 'string' || !message.trim()) return '上游拒绝请求';
    return redactProviderMessage(message, managedHeaders);
  } catch {
    return '上游拒绝请求';
  }
}

function valueAtObjectPath(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const segment of path) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function isScalarValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean';
}

function matchErrorRule(
  rule: MediaErrorRule,
  status: number,
  buffer: Buffer,
  managedHeaders: Record<string, string>,
): { payload: unknown; message: string } | null {
  const statusMatches = rule.status ? rule.status.includes(status) : status >= 200 && status < 300;
  if (!statusMatches) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(buffer.toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const value = valueAtObjectPath(payload, rule.path);
  const matched = rule.missing === true
    ? value === undefined
    : rule.equals !== undefined
      ? isScalarValue(value) && String(value) === String(rule.equals)
      : rule.notEquals !== undefined && isScalarValue(value) && String(value) !== String(rule.notEquals);
  if (!matched) return null;
  const declared = rule.messagePath ? valueAtObjectPath(payload, rule.messagePath) : undefined;
  const message = isScalarValue(declared) && String(declared).trim()
    ? redactProviderMessage(String(declared), managedHeaders)
    : providerErrorMessage(buffer, managedHeaders);
  return { payload, message };
}

function multipartRequestBody(
  body: Record<string, unknown>,
  fileGuides: readonly MediaMultipartFileGuide[],
): FormData {
  const form = new FormData();
  const filesByBodyField = new Map(fileGuides.map((guide) => [guide.bodyField, guide]));
  for (const [field, value] of Object.entries(body)) {
    const fileGuide = filesByBodyField.get(field);
    if (!fileGuide) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        form.append(field, String(value));
        continue;
      }
      if (value === undefined || value === null) continue;
      throw new MediaInvocationError(
        'REQUEST_INVALID',
        `multipart 字段 ${field} 必须是字符串、数字或布尔值`,
      );
    }

    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0 || values.length > fileGuide.maxItems) {
      throw new MediaInvocationError(
        'MEDIA_INPUT_INVALID',
        `媒体字段 ${field} 必须包含 1–${fileGuide.maxItems} 个文件`,
      );
    }
    for (const [index, item] of values.entries()) {
      if (typeof item !== 'string') {
        throw new MediaInvocationError('MEDIA_INPUT_INVALID', `媒体字段 ${field} 必须是媒体地址`);
      }
      const parsed = parseDataUrl(item);
      const encoded = parsed?.base64 ? normalizeBase64Payload(parsed.payload) : null;
      if (!parsed || !encoded) {
        throw new MediaInvocationError(
          'MEDIA_INPUT_INVALID',
          `multipart 媒体字段 ${field} 必须使用 Cindy 受管媒体`,
        );
      }
      const mimeType = parsed.mimeType;
      const buffer = Buffer.from(encoded, 'base64');
      if (
        buffer.byteLength === 0 ||
        !mimeType.startsWith(`${fileGuide.kind}/`) ||
        !runtime().blobStore.supportedMime(mimeType) ||
        sniffMediaMime(buffer, mimeType) !== mimeType
      ) {
        throw new MediaInvocationError(
          'MEDIA_INPUT_INVALID',
          `媒体字段 ${field} 不是 Cindy 支持的 ${fileGuide.kind} 文件`,
        );
      }
      const extension =
        ({
          'image/jpeg': 'jpg',
          'video/quicktime': 'mov',
          'audio/mpeg': 'mp3',
          'audio/mp4': 'm4a',
        } as Record<string, string>)[mimeType] ?? mimeType.split('/')[1];
      form.append(
        fileGuide.formField,
        new Blob([buffer], { type: mimeType }),
        `${field}-${index + 1}.${extension}`,
      );
    }
  }
  return form;
}

async function dispatchRequest(input: {
  invocationId: string;
  providerId: string;
  modelId: string;
  capability: MediaCapability;
  connection: MediaConnection;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  bodyEncoding?: 'json' | 'multipart';
  multipartFiles?: readonly MediaMultipartFileGuide[];
  timeoutMs: number;
  maxResponseBytes: number;
  operation: 'submit' | 'poll';
  errorRule?: MediaErrorRule;
  beforeDispatch?(): void;
  recordBilling?(response: Response): Promise<void>;
  authRetried?: boolean;
}): Promise<unknown> {
  const wirePath = input.path.replaceAll('{model}', encodeURIComponent(input.connection.requestModelId ?? input.modelId));
  const prefix = input.connection.pathPrefix ?? '';
  const url = requestUrl(input.connection.baseUrl, `${prefix}${wirePath}`);
  if (prefix && !isMediaUrlWithinBase(url, input.connection.baseUrl)) {
    throw new MediaInvocationError('GUIDE_INVALID', '调用说明的请求路径越出当前连接范围');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  timeout.unref?.();
  const startedAt = Date.now();
  const requestLog = {
    invocationId: input.invocationId,
    providerId: input.providerId,
    modelId: input.modelId,
    capability: input.capability,
    operation: input.operation,
    method: input.method,
    url: mediaRequestUrlForLog(url),
  };
  let responseStatus: number | undefined;
  let dispatched = false;
  let deferredBeforeDispatch: MediaDownloadError | undefined;
  try {
    const requestBody = input.body
      ? input.bodyEncoding === 'multipart'
        ? multipartRequestBody(input.body, input.multipartFiles ?? [])
        : JSON.stringify(input.body)
      : undefined;
    log.info('media request dispatch', {
      ...requestLog,
      params: mediaRequestParamsForLog(input.body ?? {}),
    });
    const runBeforeDispatch = input.beforeDispatch
      ? () => {
          try {
            input.beforeDispatch?.();
            input.connection.assertCurrent?.();
            if (input.operation === 'submit') input.connection.beforeSubmit?.();
          } catch (error) {
            dispatched = false;
            if (error instanceof MediaDownloadError) deferredBeforeDispatch = error;
            throw error;
          }
        }
      : undefined;
    if (runBeforeDispatch) {
      runBeforeDispatch();
    } else {
      input.connection.assertCurrent?.();
      if (input.operation === 'submit') input.connection.beforeSubmit?.();
    }
    const managedHeaders: Record<string, string> = {
      ...(input.connection.apiKey ? { Authorization: `Bearer ${input.connection.apiKey}` } : {}),
      ...(input.connection.headers ?? {}),
    };
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(input.body && input.bodyEncoding !== 'multipart'
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(input.headers ?? {}),
      ...managedHeaders,
    };
    dispatched = true;
    const response = await runtime().outboundFetch(
      url,
      {
        method: input.method,
        headers,
        ...(requestBody ? { body: requestBody } : {}),
        redirect: 'error',
        signal: controller.signal,
      },
      runBeforeDispatch,
    );
    responseStatus = response.status;
    if (response.status === 401) input.connection.onUnauthorized?.();
    log.info('media request response', {
      ...requestLog,
      status: response.status,
      durationMs: Date.now() - startedAt,
    });
    const [body, billing] = await Promise.allSettled([
      readBoundedResponse(response, input.maxResponseBytes).finally(() => clearTimeout(timeout)),
      input.recordBilling?.(response),
    ]);
    if (body.status === 'rejected') throw body.reason;
    if (response.status === 401 || response.status === 403) {
      let refreshed: unknown;
      try {
        refreshed = await input.connection.onAuthRejected?.({ status: response.status, body: body.value.toString('utf8') });
      } catch (error) {
        log.warn('native media auth recovery failed', { error: mediaErrorForLog(error) });
      }
      if (refreshed === true && input.operation === 'poll' && !input.authRetried) {
        return dispatchRequest({ ...input, authRetried: true });
      }
    }
    if (billing.status === 'rejected') {
      log.warn('media billing failed', { error: mediaErrorForLog(billing.reason) });
    }
    const buffer = body.value;
    if (input.operation === 'poll') input.connection.assertCurrent?.();
    const terminal = input.errorRule ? matchErrorRule(input.errorRule, response.status, buffer, managedHeaders) : null;
    if (terminal) {
      throw input.operation === 'poll'
        ? new MediaUpstreamFailure('UPSTREAM_TASK_FAILED', `上游媒体任务失败（HTTP ${response.status}）：${terminal.message}`, response.status, terminal.payload)
        : new MediaUpstreamFailure('UPSTREAM_REJECTED', `上游返回 HTTP ${response.status}: ${terminal.message}`, response.status, terminal.payload);
    }
    if (!response.ok) {
      if (input.providerId === 'xd' && input.operation === 'submit' && input.method === 'POST'
        && input.capability.startsWith('video.') && isVideoBudgetExceeded(response.status, buffer)) {
        throw new MediaInvocationError(VIDEO_BUDGET_EXCEEDED.code, VIDEO_BUDGET_EXCEEDED.message, false, response.status);
      }
      const message = providerErrorMessage(buffer, managedHeaders);
      const retryHeader = response.headers.get('x-should-retry')?.trim().toLowerCase();
      const pollRetryable = retryHeader === 'false'
        ? false
        : retryHeader === 'true'
          ? true
          : response.status === 404 || response.status === 410
            ? false
            : undefined;
      if (response.status >= 500) {
        if (input.operation === 'poll') {
          if (pollRetryable === false) {
            throw new MediaInvocationError(
              'UPSTREAM_REJECTED',
              `上游状态查询返回 HTTP ${response.status}: ${message}`,
              false,
              response.status,
              false,
            );
          }
          throw new MediaInvocationError(
            'POLL_UNAVAILABLE',
            `上游状态查询返回 HTTP ${response.status}，可稍后重试`,
            false,
            response.status,
            true,
          );
        }
        throw new MediaInvocationError(
          'SUBMISSION_OUTCOME_UNKNOWN',
          `上游返回 HTTP ${response.status}，无法确认任务是否已经创建；不要自动重提`,
          true,
          response.status,
        );
      }
      throw new MediaInvocationError(
        'UPSTREAM_REJECTED',
        `上游返回 HTTP ${response.status}: ${message}`,
        false,
        response.status,
        pollRetryable,
      );
    }
    try {
      return JSON.parse(buffer.toString('utf8')) as unknown;
    } catch {
      if (input.operation === 'submit') {
        throw new MediaInvocationError(
          'SUBMISSION_OUTCOME_UNKNOWN',
          '上游已返回成功状态，但响应不是合法 JSON，无法确认任务结果；不要自动重提',
          true,
        );
      }
      throw new MediaInvocationError('UPSTREAM_RESPONSE_INVALID', '上游成功响应不是合法 JSON');
    }
  } catch (error) {
    if (deferredBeforeDispatch) {
      throw deferredBeforeDispatch;
    }
    const stack = mediaErrorStackForLog(error);
    log.warn('media request failed', {
      ...requestLog,
      ...(responseStatus !== undefined ? { status: responseStatus } : {}),
      durationMs: Date.now() - startedAt,
      dispatched,
      error: mediaRequestParamsForLog(error instanceof Error ? error.message : String(error)),
      ...(error instanceof Error ? { errorName: error.name } : {}),
      ...(stack ? { stack } : {}),
    });
    if (error instanceof MediaInvocationError) {
      if (error.code === 'CONNECTION_CHANGED' && dispatched && input.operation === 'submit') {
        throw new MediaInvocationError('SUBMISSION_OUTCOME_UNKNOWN', '视频请求已发出后连接发生改变，无法确认结果；不要重新提交', true);
      }
      throw error;
    }
    if (!dispatched) {
      throw new MediaInvocationError(
        'REQUEST_BUILD_FAILED',
        `请求在本地组装失败，未向上游发起、不产生费用，可安全重试：${mediaErrorForLog(error)}`,
      );
    }
    const aborted = error instanceof Error && error.name === 'AbortError';
    if (input.operation === 'poll') {
      throw new MediaInvocationError(
        'POLL_UNAVAILABLE',
        aborted ? '上游状态查询超时，可稍后重试' : '上游状态查询网络失败，可稍后重试',
      );
    }
    throw new MediaInvocationError(
      'SUBMISSION_OUTCOME_UNKNOWN',
      aborted
        ? '上游请求超时，无法确认任务是否已经创建；不要自动重提'
        : '上游网络请求失败，无法确认任务是否已经创建；不要自动重提',
      true,
    );
  } finally {
    clearTimeout(timeout);
  }
}

function setObjectPath(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cursor: Record<string, unknown> = target;
  for (const [index, segment] of path.entries()) {
    if (!segment || segment === '*' || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new MediaInvocationError('GUIDE_INVALID', '调用说明包含不安全的注入路径');
    }
    if (index === path.length - 1) {
      cursor[segment] = value;
      return;
    }
    const next = cursor[segment];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      const created: Record<string, unknown> = {};
      cursor[segment] = created;
      cursor = created;
    } else {
      cursor = next as Record<string, unknown>;
    }
  }
}

function matchesResultFilters(value: unknown, filters: readonly MediaResultFilter[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return filters.every(({ field, equals, startsWith }) => {
    const candidate = Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
    return typeof candidate === 'string' &&
      (equals !== undefined ? candidate === equals : startsWith !== undefined && candidate.startsWith(startsWith));
  });
}

interface PathMatch {
  value: unknown;
  trail: readonly unknown[];
}

function childValues(candidate: unknown, segment: string): unknown[] {
  if (!candidate || typeof candidate !== 'object') return [];
  if (segment === '*') return Array.isArray(candidate) ? candidate : Object.values(candidate);
  const child = (candidate as Record<string, unknown>)[segment];
  return child === undefined ? [] : [child];
}

function matchesAtPath(value: unknown, path: readonly string[], filters: readonly MediaResultFilter[] = []): PathMatch[] {
  let matches: PathMatch[] = [{ value, trail: [] }];
  for (const [index, segment] of path.entries()) {
    const predicates = segment === '*' ? filters.filter((filter) => filter.at === index) : [];
    const next: PathMatch[] = [];
    for (const match of matches) {
      for (const child of childValues(match.value, segment)) {
        if (predicates.length && !matchesResultFilters(child, predicates)) continue;
        next.push({ value: child, trail: [...match.trail, child] });
      }
    }
    matches = next;
  }
  return matches;
}

function valuesAtPath(value: unknown, path: readonly string[]): unknown[] {
  return matchesAtPath(value, path).map((match) => match.value);
}

function resultItemValue(
  { source, at, field }: MediaResultItemField,
  trail: readonly unknown[],
  taskId: string | undefined,
): unknown {
  if (source === 'taskId') return taskId;
  const item = at === undefined ? undefined : trail[at];
  if (!item || typeof item !== 'object' || Array.isArray(item) || field === undefined || !Object.hasOwn(item, field)) {
    return undefined;
  }
  return (item as Record<string, unknown>)[field];
}

function resultItemFields(
  extractor: MediaResultExtractor,
  trail: readonly unknown[],
  invocation: Pick<StoredMediaInvocation, 'id' | 'taskId'>,
): Record<string, string | number> {
  const fields: Record<string, string | number> = {};
  for (const itemField of extractor.itemFields ?? []) {
    const value = resultItemValue(itemField, trail, invocation.taskId);
    if ((typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && RESULT_ITEM_TEXT.test(value))) {
      fields[itemField.name] = value;
      continue;
    }
    log.warn('media result item field dropped', {
      invocationId: invocation.id,
      field: itemField.name,
      reason: value === undefined ? 'missing' : 'invalid',
    });
  }
  return fields;
}

function taskIdFrom(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  }
  return undefined;
}

function upstreamStatus(value: unknown): string {
  if (typeof value === 'string') return value;
  return (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean' ? String(value) : '';
}

async function readLocalMediaRef(
  ref: string,
  state: { localInputs: number; localBytes: number },
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  let buffer: Buffer;
  let mimeType: string;
  if (ref.startsWith('cindy-media://')) {
    const loaded = await runtime().blobStore.readFile(ref);
    buffer = loaded.buffer;
    mimeType = loaded.mimeType;
  } else if (ref.startsWith('xdt-image://')) {
    const resolved = runtime().imageCache.resolveSafe(ref);
    buffer = await fs.readFile(resolved.absPath);
    mimeType = resolved.mimeType;
  } else {
    return null;
  }
  if (mimeType === SVG_MIME) throw new MediaInvocationError('MEDIA_INPUT_INVALID', SVG_REFERENCE_MESSAGE);
  state.localInputs += 1;
  state.localBytes += buffer.byteLength;
  if (
    state.localInputs > MAX_LOCAL_MEDIA_INPUTS ||
    state.localBytes > MAX_LOCAL_MEDIA_INPUT_TOTAL_BYTES
  ) {
    throw new MediaInvocationError('MEDIA_INPUT_INVALID', '本地参考媒体数量或总大小超过限制');
  }
  const supportedKind = ['image/', 'video/', 'audio/'].some((prefix) => mimeType.startsWith(prefix));
  if (
    buffer.byteLength > MAX_LOCAL_MEDIA_INPUT_BYTES ||
    !supportedKind ||
    !runtime().blobStore.supportedMime(mimeType)
  ) {
    throw new MediaInvocationError(
      'MEDIA_INPUT_INVALID',
      `本地参考媒体必须是 ${MAX_LOCAL_MEDIA_INPUT_BYTES} 字节以内的受支持文件`,
    );
  }
  return { buffer, mimeType };
}

async function localMediaDataUrl(
  ref: string,
  state: { localInputs: number; localBytes: number },
): Promise<string | null> {
  const local = await readLocalMediaRef(ref, state);
  return local ? `data:${local.mimeType};base64,${local.buffer.toString('base64')}` : null;
}

function isLocalMediaRef(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('cindy-media://') || value.startsWith('xdt-image://'));
}

function localMediaRuleFor(rules: readonly MediaLocalMediaInput[], path: readonly string[]): MediaLocalMediaInput | undefined {
  return rules.find((rule) => rule.path.length === path.length &&
    rule.path.every((segment, index) => segment === '*' || segment === path[index]));
}

async function expandLocalMediaRefs(
  value: unknown,
  state: { nodes: number; localInputs: number; localBytes: number },
  depth = 0,
  rules: readonly MediaLocalMediaInput[] = [],
  path: readonly string[] = [],
): Promise<unknown> {
  state.nodes += 1;
  if (depth > 24 || state.nodes > 10_000) {
    throw new MediaInvocationError('REQUEST_INVALID', '请求 body 嵌套过深或字段过多');
  }
  if (typeof value === 'string') return (await localMediaDataUrl(value, state)) ?? value;
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    for (const [index, item] of value.entries()) {
      const itemPath = [...path, String(index)];
      if (isLocalMediaRef(item) && localMediaRuleFor(rules, itemPath)) {
        throw new MediaInvocationError('REQUEST_INVALID', `本地参考媒体 ${itemPath.join('.')} 必须放在对象字段中`);
      }
      output.push(await expandLocalMediaRefs(item, state, depth + 1, rules, itemPath));
    }
    return output;
  }
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    const mimeTypes: Array<[string, string]> = [];
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
        throw new MediaInvocationError('REQUEST_INVALID', `请求 body 包含非法字段 ${key}`);
      }
      const childPath = [...path, key];
      const rule = isLocalMediaRef(child) ? localMediaRuleFor(rules, childPath) : undefined;
      const local = rule ? await readLocalMediaRef(child as string, state) : null;
      if (rule && local) {
        output[key] = local.buffer.toString('base64');
        if (rule.mimeTypeField) mimeTypes.push([rule.mimeTypeField, local.mimeType]);
        continue;
      }
      output[key] = await expandLocalMediaRefs(child, state, depth + 1, rules, childPath);
    }
    for (const [field, mimeType] of mimeTypes) output[field] = mimeType;
    return output;
  }
  return value;
}

async function prepareRequestBody(
  body: Record<string, unknown>,
  guide: PreparedMediaInvocationGuide,
): Promise<Record<string, unknown>> {
  const expanded = await expandLocalMediaRefs(body, { nodes: 0, localInputs: 0, localBytes: 0 }, 0,
    guide.request.localMedia ?? []);
  if (!expanded || typeof expanded !== 'object' || Array.isArray(expanded)) {
    throw new MediaInvocationError('REQUEST_INVALID', '请求 body 必须是 JSON 对象');
  }
  const output = expanded as Record<string, unknown>;
  if (guide.request.bodyModelPath) setObjectPath(output, guide.request.bodyModelPath, guide.modelId);
  const bytes = Buffer.byteLength(JSON.stringify(output), 'utf8');
  if (bytes > guide.request.maxRequestBytes) {
    throw new MediaInvocationError(
      'REQUEST_TOO_LARGE',
      `请求 body 超过 ${guide.request.maxRequestBytes} 字节限制`,
    );
  }
  return output;
}

async function localImagePath(
  ref: string,
  state: { localInputs: number; localBytes: number },
): Promise<string> {
  let resolved: { absPath: string; mimeType: string };
  try {
    if (ref.startsWith('cindy-media://')) resolved = runtime().blobStore.resolveSafe(ref);
    else if (ref.startsWith('xdt-image://')) resolved = runtime().imageCache.resolveSafe(ref);
    else throw new Error('unsupported local media reference');
  } catch {
    throw new MediaInvocationError(
      'MEDIA_INPUT_INVALID',
      '第三方 Provider 参考图必须是 Cindy 本地媒体引用',
    );
  }
  if (resolved.mimeType === SVG_MIME) throw new MediaInvocationError('MEDIA_INPUT_INVALID', SVG_REFERENCE_MESSAGE);
  const stat = await fs.stat(resolved.absPath);
  state.localInputs += 1;
  state.localBytes += stat.size;
  if (
    state.localInputs > MAX_LOCAL_MEDIA_INPUTS ||
    state.localBytes > MAX_LOCAL_MEDIA_INPUT_TOTAL_BYTES ||
    stat.size <= 0 ||
    stat.size > MAX_LOCAL_MEDIA_INPUT_BYTES ||
    !resolved.mimeType.startsWith('image/')
  ) {
    throw new MediaInvocationError('MEDIA_INPUT_INVALID', '参考图数量、大小或格式不受支持');
  }
  return resolved.absPath;
}

async function providerImageRequest(
  invocation: StoredMediaInvocation,
  body: Record<string, unknown>,
  model: Pick<ProviderMediaRuntimeModel, 'id' | 'imageProtocol'>,
): Promise<ImageParameters & {
  prompt: string;
  imagePaths: string[];
}> {
  const prompt = body.prompt;
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || prompt.length > 100_000) {
    throw new MediaInvocationError('REQUEST_INVALID', 'prompt 必须是非空字符串');
  }
  let options: ImageParameters;
  try {
    const nativeParameters = { ...body };
    for (const key of ['model', 'prompt', 'image', 'aspect_ratio', 'size', 'resolution', 'quality'])
      delete nativeParameters[key];
    options = normalizeImageParameters(model.imageProtocol, model.id, {
      aspectRatio: body.aspect_ratio as string | undefined,
      size: body.size as string | undefined,
      resolution: body.resolution as string | undefined,
      quality: body.quality as string | undefined,
      nativeParameters,
    });
  } catch (error) {
    throw new MediaInvocationError('REQUEST_INVALID', (error as Error).message);
  }
  const imagePaths: string[] = [];
  const state = { nodes: 0, localInputs: 0, localBytes: 0 };
  if (options.nativeParameters) {
    options.nativeParameters = await expandLocalMediaRefs(
      options.nativeParameters, state,
    ) as Record<string, unknown>;
  }
  if (invocation.capability === 'image.edit') {
    const raw = body.image;
    const refs = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    if (
      refs.length === 0 ||
      refs.some((value) => typeof value !== 'string' || value.length === 0)
    ) {
      throw new MediaInvocationError('REQUEST_INVALID', 'image.edit 必须提供本地图片引用');
    }
    for (const ref of refs as string[]) imagePaths.push(await localImagePath(ref, state));
  }
  const requestBytes = Buffer.byteLength(JSON.stringify({
    ...body, ...options.nativeParameters, model: model.id,
  }), 'utf8');
  if (requestBytes > invocation.guide.request.maxRequestBytes) {
    throw new MediaInvocationError('REQUEST_TOO_LARGE', `请求 body 超过 ${invocation.guide.request.maxRequestBytes} 字节限制`);
  }
  return {
    prompt,
    imagePaths,
    ...options,
  };
}

function maxResultBytes(kind: MediaResultKind): number {
  if (kind === 'image') return MAX_IMAGE_RESULT_BYTES;
  if (kind === 'audio') return MAX_AUDIO_RESULT_BYTES;
  return MAX_VIDEO_RESULT_BYTES;
}

function assertResultMime(kind: MediaResultKind, mimeType: string): void {
  if (!mimeType.startsWith(`${kind}/`) || !runtime().blobStore.supportedMime(mimeType)) {
    throw new MediaInvocationError(
      'MEDIA_RESULT_INVALID',
      `上游返回的字节不是 Cindy 支持的 ${kind} 媒体`,
    );
  }
}

async function mediaBytes(
  raw: string,
  extractor: MediaResultExtractor,
  scope: MediaAuthScope,
): Promise<BlobSource & { mimeType: string; dispose?(): Promise<void> }> {
  let buffer: Buffer;
  let headerMime: string | null = null;
  if (extractor.encoding === 'url') {
    const taskContent = scope.taskContent;
    const download = (url: string) => runtime().downloadMediaResult({
      raw: url,
      allowedHosts: [...(extractor.allowedUrlHosts ?? []), ...(taskContent?.resultHosts ?? [])],
      allowedOrigin: taskContent?.videoRoute?.resultOrigin(extractor),
      context: scope.downloadContext,
      assertActive: () => assertAuthScope(scope),
    });
    const downloaded = taskContent && videoRuntime().videoTaskContent.isVideoTaskContentRef(raw, taskContent.taskId, taskContent.connection.baseUrl, taskContent.contentPath)
      ? await videoRuntime().videoTaskContent.fetchVideoTaskContent(taskContent.connection, taskContent.taskId, scope.downloadContext?.signal,
        taskContent.contentPath, taskContent.observeBilling
          ? { observeBilling: taskContent.observeBilling, downloadRedirect: download } : undefined)
      : await download(raw);
    try {
      const file = await fs.open(downloaded.filePath, 'r');
      try {
        let probe = Buffer.alloc(extractor.kind === 'image' ? DECLARED_SVG_PROBE_BYTES : 4096);
        const first = await file.read(probe, 0, probe.length, 0);
        probe = probe.subarray(0, first.bytesRead);
        const needed = additionalMp3BytesNeeded(probe);
        if (needed && needed > probe.length) {
          probe = Buffer.alloc(needed);
          const read = await file.read(probe, 0, probe.length, 0);
          probe = probe.subarray(0, read.bytesRead);
        }
        const declaredMime = extractor.mediaType ?? downloaded.headerMime ?? '';
        if (extractor.kind === 'image' && isSvg(probe, declaredMime)) {
          return { filePath: downloaded.filePath, mimeType: SVG_MIME, dispose: downloaded.dispose };
        }
        const mimeType = sniffMediaMime(probe, declaredMime);
        if (!mimeType) throw new MediaInvocationError('MEDIA_RESULT_INVALID', '无法从上游字节识别媒体类型');
        assertResultMime(extractor.kind, mimeType);
        return { filePath: downloaded.filePath, mimeType, dispose: downloaded.dispose };
      } finally {
        await file.close();
      }
    } catch (error) {
      await downloaded.dispose();
      throw error;
    }
  } else if (extractor.encoding === 'hex') {
    const encoded = raw.replace(/\s/g, '');
    if (encoded.length > maxResultBytes(extractor.kind) * 2 + 16) {
      throw new MediaInvocationError('MEDIA_RESULT_TOO_LARGE', '上游 hex 媒体超过大小限制');
    }
    if (encoded.length === 0 || encoded.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(encoded)) {
      throw new MediaInvocationError('MEDIA_RESULT_INVALID', '上游 hex 媒体编码不合法');
    }
    buffer = Buffer.from(encoded, 'hex');
  } else if (extractor.encoding === 'base64url') {
    const encoded = raw.replace(/\s/g, '');
    if (encoded.length > Math.ceil((maxResultBytes(extractor.kind) * 4) / 3) + 16) {
      throw new MediaInvocationError('MEDIA_RESULT_TOO_LARGE', '上游 base64url 媒体超过大小限制');
    }
    const unpadded = encoded.replace(/={1,2}$/, '');
    const standard = unpadded.replaceAll('-', '+').replaceAll('_', '/');
    const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=');
    if (!/^[A-Za-z0-9_-]+$/.test(unpadded) || unpadded.length % 4 === 1 ||
        (encoded !== unpadded && encoded.length % 4 !== 0) || !isCanonicalBase64(padded)) {
      throw new MediaInvocationError('MEDIA_RESULT_INVALID', '上游 base64url 媒体编码不合法');
    }
    buffer = Buffer.from(padded, 'base64');
  } else {
    const dataUrl = parseBase64DataUrl(raw, /^data:([^;,]+);base64$/, {
      allowLineTerminators: true,
    });
    const encoded = (dataUrl ? dataUrl.payload : raw).replace(/\s/g, '');
    headerMime = dataUrl?.header[1]?.toLowerCase() ?? null;
    if (encoded.length > Math.ceil((maxResultBytes(extractor.kind) * 4) / 3) + 16) {
      throw new MediaInvocationError('MEDIA_RESULT_TOO_LARGE', '上游 base64 媒体超过大小限制');
    }
    if (!isCanonicalBase64(encoded)) {
      throw new MediaInvocationError('MEDIA_RESULT_INVALID', '上游 base64 媒体编码不合法');
    }
    buffer = Buffer.from(encoded, 'base64');
  }
  if (buffer.byteLength === 0 || buffer.byteLength > maxResultBytes(extractor.kind)) {
    throw new MediaInvocationError('MEDIA_RESULT_INVALID', '上游返回空媒体或媒体超过大小限制');
  }
  const declaredMime = extractor.mediaType ?? headerMime ?? '';
  if (extractor.kind === 'image' && isSvg(buffer, declaredMime)) return { buffer, mimeType: SVG_MIME };
  const mimeType = sniffMediaMime(buffer, declaredMime);
  if (!mimeType) throw new MediaInvocationError('MEDIA_RESULT_INVALID', '无法从上游字节识别媒体类型');
  assertResultMime(extractor.kind, mimeType);
  return { buffer, mimeType };
}

async function ingestResult(
  source: BlobSource & { mimeType: string; vector?: true },
  scope: MediaAuthScope,
  db: DbClient,
): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    assertAuthScope(scope);
    try {
      const stored = await runtime().ingestMedia(
        { ...source, refs: [], assertStillValid: () => assertAuthScope(scope) },
        db.drizzle,
      );
      assertAuthScope(scope);
      return stored.url;
    } catch (error) {
      assertAuthScope(scope);
      if (attempt >= 2) throw error;
      await delay(250 * 2 ** attempt, undefined, { signal: scope.downloadContext?.signal });
    }
  }
}

async function renderSvg(svgUrl: string, scope: MediaAuthScope): Promise<Buffer | null> {
  const { absPath } = runtime().blobStore.resolveSafe(svgUrl);
  const preview = await runtime().renderSvgPreview(absPath).catch(() => null);
  assertAuthScope(scope);
  return preview;
}

async function materializeResults(
  payload: unknown,
  extractors: readonly MediaResultExtractor[],
  scope: MediaAuthScope,
  db: DbClient,
  invocation: StoredMediaInvocation,
  imageBaseUrl?: string,
): Promise<Record<string, unknown>> {
  const { binding } = invocation.guide;
  const found: Array<{ raw: string; extractor: MediaResultExtractor; fields: Record<string, string | number> }> = [];
  const seen = new Set<string>();
  for (const extractor of extractors) {
    for (const { value, trail } of matchesAtPath(payload, extractor.path, extractor.filters)) {
      if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
      seen.add(value);
      found.push({ raw: value, extractor, fields: resultItemFields(extractor, trail, invocation) });
      if (found.length > MAX_MEDIA_RESULTS) {
        throw new MediaInvocationError('MEDIA_RESULT_INVALID', '上游返回的媒体结果数量超过限制');
      }
    }
  }
  if (found.length === 0 && scope.taskContent?.contentPath) {
    const extractor = extractors.find(item => item.encoding === 'url' && item.kind === 'video');
    if (extractor) found.push({
      raw: videoRuntime().videoTaskContent.videoTaskContentUrl(scope.taskContent.taskId, scope.taskContent.connection.baseUrl, scope.taskContent.contentPath),
      extractor,
      fields: resultItemFields(extractor, [], invocation),
    });
  }
  if (found.length === 0) {
    throw new MediaInvocationError('MEDIA_RESULT_MISSING', '上游成功响应中没有找到媒体结果');
  }
  const images: string[] = [];
  const svgs: string[] = [];
  const videos: string[] = [];
  const audio: string[] = [];
  const outputs: Array<Record<string, string | number>> = [];
  for (const item of found) {
    assertAuthScope(scope);
    let media: Awaited<ReturnType<typeof mediaBytes>>;
    try {
      const extractor = 'guideSource' in binding && binding.guideSource === 'custom'
        ? { ...item.extractor, allowedUrlHosts: [] } : item.extractor;
      const raw = imageBaseUrl && extractor.kind === 'image' && extractor.encoding === 'url'
        ? resolveImageResultUrl(item.raw, imageBaseUrl) : item.raw;
      media = await mediaBytes(raw, extractor, scope);
    } catch (error) {
      assertAuthScope(scope);
      throw error;
    }
    try {
      assertAuthScope(scope);
      const url = await ingestResult({
        ...(media.filePath !== undefined ? { filePath: media.filePath } : { buffer: media.buffer }),
        mimeType: media.mimeType,
        ...(media.mimeType === SVG_MIME ? { vector: true } : {}),
      }, scope, db);
      if (media.mimeType === SVG_MIME) svgs.push(url);
      else if (item.extractor.kind === 'image') images.push(url);
      else if (item.extractor.kind === 'video') videos.push(url);
      else audio.push(url);
      outputs.push({ url, kind: item.extractor.kind, ...item.fields });
    } finally {
      await media.dispose?.();
    }
  }
  const showPreviews = svgs.length > images.length;
  let embeddable = true;
  for (const svg of svgs) {
    const preview = await renderSvg(svg, scope);
    if (!preview) embeddable = false;
    else if (showPreviews) images.push(await ingestResult({ buffer: preview, mimeType: 'image/png' }, scope, db));
  }
  return {
    ...(images.length > 0 ? { xdt_image_urls: images } : {}),
    ...(svgs.length > 0 ? { svg_urls: svgs, svg_embeddable: embeddable } : {}),
    ...(videos.length > 0 ? { xdt_video_urls: videos } : {}),
    ...(audio.length > 0
      ? { xdt_audio_tracks: audio.map((url) => ({ xdt_audio_url: url, kind: 'generated' })) }
      : {}),
    ...(found.some(({ fields }) => Object.keys(fields).length > 0) ? { media_outputs: outputs } : {}),
  };
}

function persistedResponse(invocation: StoredMediaInvocation): unknown {
  if (!invocation.responseJson) {
    throw new MediaInvocationError('MEDIA_RESULT_MISSING', '已提交调用缺少可恢复的上游响应');
  }
  try {
    const receipt = readMediaInvocationReceipt(invocation.responseJson);
    if (receipt.result === undefined) throw new Error('no result receipt');
    return receipt.result;
  } catch {
    throw new MediaInvocationError('MEDIA_RESULT_INVALID', '已提交调用保存的上游响应不合法');
  }
}

function completedInvocationResult(invocation: StoredMediaInvocation): Record<string, unknown> {
  const media = persistedResponse(invocation);
  if (!media || typeof media !== 'object' || Array.isArray(media)) {
    throw new MediaInvocationError('MEDIA_RESULT_INVALID', '已完成调用保存的媒体结果不合法');
  }
  return {
    ...(media as Record<string, unknown>),
    ...(invocation.capability === 'image.generate' || invocation.capability === 'image.edit'
      ? {
          hint: 'svg_embeddable' in media
            ? media.svg_embeddable ? SVG_EMBEDDABLE_HINT : SVG_NOT_EMBEDDABLE_HINT
            : '请在最终回复中使用返回的 cindy-media:// 地址只嵌入展示一次；若未嵌入，客户端会用工具结果兜底展示。',
        }
      : {}),
    ok: true,
    status: 'complete',
    invocation_id: invocation.id,
  };
}

function valuedMediaInvocation(invocation: StoredMediaInvocation): boolean {
  const { binding, response } = invocation.guide;
  return binding.executor === 'provider-http' && isByokProviderId(binding.providerId) &&
    Boolean((response.mode === 'sync' ? response.usageTokensPath : response.poll.usageTokensPath)?.length);
}

function receiptValueTarget(receipt: MediaInvocationReceipt): { valueTarget?: MediaValueTarget } {
  return receipt.valueTarget ? { valueTarget: receipt.valueTarget } : {};
}

async function captureMediaValueTarget(
  invocation: StoredMediaInvocation,
  scope: MediaAuthScope,
  db: DbClient,
  sessionId: string | undefined,
  modelName: string | undefined,
): Promise<MediaValueTarget | undefined> {
  if (!sessionId || !valuedMediaInvocation(invocation)) return undefined;
  let turn: { clientId: string } | null = null;
  try {
    turn = await runtime().byokMediaValue.captureTurn(db, sessionId);
  } catch (error) {
    log.warn('media value round not captured', { error: describeErrorChain(error) });
  }
  assertAuthScope(scope, invocation.owner);
  return turn ? { sessionId, clientId: turn.clientId, key: invocation.id, ...(modelName ? { modelName } : {}) } : undefined;
}

function mediaValueTarget(invocation: StoredMediaInvocation): MediaValueTarget | undefined {
  return valuedMediaInvocation(invocation) ? readMediaInvocationReceipt(invocation.responseJson).valueTarget : undefined;
}

async function recordMediaValue(
  invocation: StoredMediaInvocation,
  valueTarget: MediaValueTarget | undefined,
  response: unknown,
  scope: MediaAuthScope,
  db: DbClient,
): Promise<void> {
  if (!valueTarget) return;
  const guide = invocation.guide.response;
  const tokens = mediaUsageTokens(response, guide.mode === 'sync' ? guide.usageTokensPath : guide.poll.usageTokensPath);
  if (!tokens) return;
  try {
    await runtime().byokMediaValue.record({ db, target: valueTarget, providerId: invocation.guide.binding.providerId,
      modelId: invocation.modelId, tokens,
      ...(scope.downloadContext?.assertProfileWritable ? { preSend: () => scope.downloadContext?.assertProfileWritable?.() } : {}) });
  } catch (error) {
    log.warn('media value not recorded', { error: describeErrorChain(error) });
  }
}

async function touchPendingProviderReceiptBlobs(
  invocation: StoredMediaInvocation,
  media: Record<string, unknown>,
  scope: MediaAuthScope,
  db: DbClient,
): Promise<boolean> {
  const urls = Array.isArray(media.xdt_image_urls) ? media.xdt_image_urls : [];
  const hashes: string[] = [];
  for (const url of urls) {
    if (typeof url !== 'string') return false;
    const parsed = runtime().blobStore.parseBlobUrl(url);
    if (!parsed) return false;
    try {
      const resolved = runtime().blobStore.resolveSafe(url);
      const stat = await fs.stat(resolved.absPath);
      if (!stat.isFile()) {
        log.warn('pending provider receipt blob check failed', {
          operation: 'verify_pending_receipt_blob',
          stage: 'stat_blob',
          invocationId: invocation.id,
          diagnosticCode: 'NOT_A_FILE',
        });
        return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        log.warn('pending provider receipt blob check failed', {
          operation: 'verify_pending_receipt_blob',
          stage: 'stat_blob',
          invocationId: invocation.id,
          diagnosticCode: receiptBlobStatDiagnosticCode(error),
        });
      }
      return false;
    }
    hashes.push(parsed.hash);
  }
  if (hashes.length === 0) return false;
  try {
    return await touchMediaInvocationBlobs(
      hashes,
      db,
      ledgerFence(scope, invocation.owner),
    );
  } catch (error) {
    if (ledgerAuthorityLost(scope, invocation.owner)) throw error;
    log.warn('media receipt handling failed', {
      operation: 'verify_pending_receipt_blob',
      stage: 'touch_blob',
      invocationId: invocation.id,
      diagnosticCode: receiptDiagnosticCode(error),
    });
    return false;
  }
}

async function persistCompletedInvocation(
  invocation: StoredMediaInvocation,
  media: Record<string, unknown>,
  scope: MediaAuthScope,
  db: DbClient,
  onCompleted?: () => Promise<void>,
): Promise<Record<string, unknown>> {
  const responseJson = JSON.stringify(media);
  const persisted = await transitionMediaInvocation(
    {
      id: invocation.id,
      owner: invocation.owner,
      from: 'pending',
      to: 'complete',
      responseJson,
    },
    db,
    activeFence(scope, invocation.owner),
  );
  assertAuthScope(scope, invocation.owner);
  if (persisted) {
    await onCompleted?.();
    assertAuthScope(scope, invocation.owner);
    return completedInvocationResult({
      ...invocation,
      state: 'complete',
      responseJson,
    });
  }
  const current = await getMediaInvocation(invocation.id, invocation.owner, db);
  assertAuthScope(scope, invocation.owner);
  if (current?.state === 'complete' && current.responseJson) {
    return completedInvocationResult(current);
  }
  return failure('INTERNAL', '媒体结果已生成，但本地未能保存最终结果');
}

async function submitProviderInvocation(
  invocation: StoredMediaInvocation,
  body: Record<string, unknown>,
  scope: MediaAuthScope,
  db: DbClient,
): Promise<Record<string, unknown>> {
  const providerId = invocation.guide.binding.providerId;
  const shared = resolveSharedImageSource(providerId);
  const providerModel: Pick<ProviderMediaRuntimeModel, 'id' | 'imageProtocol' | 'sourceAgent' | 'sourceAgents'> | null =
    shared && invocation.capability === 'image.generate'
    ? ({ id: invocation.modelId, imageProtocol: 'openai' } as const)
    : resolveProviderMediaModel(providerId, invocation.modelId, invocation.capability);
  if (!providerModel) {
    return failure('MODEL_NOT_AVAILABLE', '该第三方媒体模型或执行来源已不可用，本次生成未发出');
  }
  const binding = invocation.guide.binding;
  const imageBinding = binding.executor === 'provider-image' && 'sourceAgent' in binding ? binding : undefined;
  const sourceAgent = imageBinding?.sourceAgent;
  const connection = sourceAgent
    ? await resolveProviderHttpConnection(providerId, invocation.modelId, invocation.capability, sourceAgent)
    : null;
  assertAuthScope(scope, invocation.owner);
  if (imageBinding && (connection?.imageProtocol !== 'gemini' ||
      connection.revision !== imageBinding.connectionRevision ||
      !(providerModel.sourceAgents ?? [providerModel.sourceAgent]).includes(imageBinding.sourceAgent))) {
    return failure('CONNECTION_CHANGED', '图像连接已改变，请重新 prepare，本次生成未发出', false, { outcomeKnown: true });
  }
  const input = await providerImageRequest(invocation, body, connection ? { ...providerModel, imageProtocol: 'gemini' } : providerModel);
  assertAuthScope(scope, invocation.owner);
  const claimed = await transitionMediaInvocation(
    {
      id: invocation.id,
      owner: invocation.owner,
      from: 'prepared',
      to: 'submitting',
    },
    db,
    activeFence(scope, invocation.owner),
  );
  if (!claimed) {
    const current = await getMediaInvocation(invocation.id, invocation.owner, db);
    assertAuthScope(scope, invocation.owner);
    return failure(
      'INVOCATION_ALREADY_USED',
      `该 invocation 当前状态为 ${current?.state ?? 'unknown'}；付费提交不可重复执行`,
    );
  }
  try {
    assertAuthScope(scope, invocation.owner);
  } catch (error) {
    return rollbackUnsubmittedInvocation(invocation, scope, db, error);
  }
  let dispatchBlocked: MediaInvocationError | undefined;
  let dispatchDeferred: MediaDownloadError | undefined;
  let result: Awaited<ReturnType<typeof invokeProviderMedia>>;
  try {
    const signal = AbortSignal.timeout(invocation.guide.request.timeoutMs);
    const channel = connection && createGeminiImageChannel({
      getApiKey: () => connection.headers['x-goog-api-key'] ?? null,
      fetchImplementation: (async (url, init) => {
        const headers = new Headers(connection.headers);
        for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
        const response = await runtime().outboundFetch(url as string, { ...init, headers, redirect: 'error' }, () => {
          try {
            assertAuthScope(scope, invocation.owner);
            connection.assertCurrent();
            const current = resolveProviderMediaModel(providerId, invocation.modelId, invocation.capability);
            if (!current || !(current.sourceAgents ?? [current.sourceAgent]).includes(sourceAgent)) {
              throw new MediaInvocationError('MODEL_NOT_AVAILABLE', '该模型或来源已停用，本次生成未发出');
            }
          } catch (error) {
            if (error instanceof MediaDownloadError) {
              dispatchDeferred = error;
              throw error;
            }
            dispatchBlocked = error instanceof MediaInvocationError ? error
              : new MediaInvocationError('CONNECTION_CHANGED', '图像连接已改变，本次生成未发出');
            throw dispatchBlocked;
          }
        });
        const bytes = await readBoundedResponse(response, invocation.guide.request.maxResponseBytes);
        return new Response(bytes.length ? new Uint8Array(bytes) : null, {
          status: response.status,
          headers: response.headers,
        });
      }) as typeof fetch,
    });
    const imageRequest = { model: providerModel.id, ...input, signal };
    let startWritten = false;
    result = channel ? decodeImageResponse(await (
      invocation.capability === 'image.edit' ? channel.editImage(imageRequest) : channel.generateImage(imageRequest)
    )) : shared ? await generateSharedImage(async command => {
      if (command.action === 'release' && !startWritten) return undefined;
      const assertCurrent = () => {
        if (command.action === 'start' && !startWritten) {
          try {
            assertAuthScope(scope, invocation.owner);
          } catch (error) {
            if (error instanceof MediaDownloadError) dispatchDeferred = error;
            throw error;
          }
        } else {
          assertLedgerAuthority(scope, invocation.owner);
        }
        const current = resolveSharedImageSource(providerId);
        if (!current || current.memberId !== shared.memberId || current.hostDeviceId !== shared.hostDeviceId) {
          throw new Error('SHARED_IMAGE_UNAVAILABLE');
        }
      };
      return invokeSharedImageSource(
        providerId,
        command,
        assertCurrent,
        command.action === 'start' ? { onRequestWritten: () => { startWritten = true; } } : undefined,
      );
    }, {
      op: 'shared-image', action: 'start', requestId: invocation.id, providerId: shared.providerId,
      model: providerModel.id, prompt: input.prompt, size: input.size,
      aspectRatio: input.aspectRatio, quality: input.quality,
      resolution: input.resolution, nativeParameters: input.nativeParameters,
    }, signal) : await invokeProviderMedia({
      providerId,
      modelId: providerModel.id,
      capability: invocation.capability,
      ...input,
      signal,
    });
  } catch (error) {
    if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
    if (dispatchDeferred) {
      return rollbackUnsubmittedInvocation(invocation, scope, db, dispatchDeferred);
    }
    const sharedFailure = error instanceof SharedImageFailure ? error : undefined;
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: dispatchBlocked || sharedFailure?.notSent ? 'failed' : 'unknown',
      },
      db,
      ledgerFence(scope, invocation.owner),
    ).catch(() => false);
    if (dispatchBlocked) return failure(dispatchBlocked.code, dispatchBlocked.message, false, { outcomeKnown: true });
    log.warn('provider media submission failed after claim', {
      providerId,
      modelId: providerModel.id,
      error: mediaErrorForLog(error),
      ...(sharedFailure ? { reason: sharedFailure.reason, notSent: sharedFailure.notSent } : {}),
    });
    if (sharedFailure?.notSent) {
      return failure('SHARED_IMAGE_NOT_SENT', `${sharedFailure.description}，本次生成未发出`, false, {
        outcomeKnown: true,
        allowedActions: ['choose_another_model', 'use_another_tool'],
      });
    }
    return submissionOutcomeUnknown(
      sharedFailure && sharedFailure.reason !== 'unknown'
        ? `第三方媒体请求未能确认结果：${sharedFailure.description}；不要自动重提`
        : error instanceof Error
          ? `第三方媒体请求未能确认结果：${mediaErrorForLog(error)}`
          : '第三方媒体请求未能确认结果；不要自动重提',
    );
  }
  if ('url' in result) {
    const response = { url: result.url };
    const responseJson = JSON.stringify(response);
    let persisted = false;
    try {
      persisted = await transitionMediaInvocation(
        { id: invocation.id, owner: invocation.owner, from: 'submitting', to: 'pending', responseJson },
        db,
        ledgerFence(scope, invocation.owner),
      );
    } catch (error) {
      if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
      log.warn('persist provider media url failed', {
        providerId,
        modelId: providerModel.id,
        error: mediaErrorForLog(error),
      });
      await transitionMediaInvocation(
        { id: invocation.id, owner: invocation.owner, from: 'submitting', to: 'unknown' },
        db,
        ledgerFence(scope, invocation.owner),
      ).catch(() => false);
      return submissionOutcomeUnknown('第三方媒体已生成，但本地未能保存结果；不要自动重提');
    }
    if (!persisted) {
      return submissionOutcomeUnknown('第三方媒体已生成，但本地未能保存结果；不要自动重提');
    }
    assertAuthScope(scope, invocation.owner);
    return materializeSyncInvocation(
      { ...invocation, state: 'pending', responseJson }, response, scope, db,
    );
  }
  let media: { xdt_image_urls: string[] };
  let responseJson: string;
  try {
    if (
      result.buffer.byteLength === 0 ||
      result.buffer.byteLength > MAX_IMAGE_RESULT_BYTES ||
      !result.mimeType.startsWith('image/') ||
      !runtime().blobStore.supportedMime(result.mimeType)
    ) {
      throw new MediaInvocationError('MEDIA_RESULT_INVALID', '第三方 Provider 返回了无效图片');
    }
    assertLedgerAuthority(scope, invocation.owner);
    const stored = await runtime().ingestMedia(
      {
        buffer: result.buffer,
        mimeType: result.mimeType,
        isCache: false,
        refs: [],
        assertStillValid: () => assertLedgerAuthority(scope, invocation.owner),
      },
      db.drizzle,
    );
    media = { xdt_image_urls: [stored.url] };
    responseJson = JSON.stringify(media);
  } catch (error) {
    if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: 'unknown',
      },
      db,
      ledgerFence(scope, invocation.owner),
    ).catch(() => false);
    log.warn('provider media submission failed after claim', {
      providerId,
      modelId: providerModel.id,
      error: mediaErrorForLog(error),
    });
    return submissionOutcomeUnknown(
      error instanceof Error
        ? `第三方媒体请求未能确认结果：${mediaErrorForLog(error)}`
        : '第三方媒体请求未能确认结果；不要自动重提',
    );
  }
  let persisted = false;
  try {
    persisted = await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: 'pending',
        responseJson,
      },
      db,
      ledgerFence(scope, invocation.owner),
    );
  } catch (error) {
    if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
    log.warn('persist provider media buffer receipt failed', {
      providerId,
      modelId: providerModel.id,
      error: mediaErrorForLog(error),
    });
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: 'unknown',
      },
      db,
      ledgerFence(scope, invocation.owner),
    ).catch(() => false);
    return submissionOutcomeUnknown('第三方媒体已生成，但本地未能保存调用结果；不要自动重提');
  }
  if (!persisted) {
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'submitting',
        to: 'unknown',
      },
      db,
      ledgerFence(scope, invocation.owner),
    ).catch(() => false);
    return submissionOutcomeUnknown('第三方媒体已生成，但本地未能保存调用结果；不要自动重提');
  }
  assertAuthScope(scope, invocation.owner);
  return persistCompletedInvocation(
    { ...invocation, state: 'pending', responseJson },
    media,
    scope,
    db,
  );
}

async function materializeSyncInvocation(
  invocation: StoredMediaInvocation,
  response: unknown,
  scope: MediaAuthScope,
  db: DbClient,
  connection?: MediaConnection,
): Promise<Record<string, unknown>> {
  const responseGuide = invocation.guide.response;
  if (responseGuide.mode !== 'sync') {
    throw new MediaInvocationError('MEDIA_RESULT_INVALID', '同步媒体调用缺少同步响应说明');
  }
  try {
    const extractors: readonly MediaResultExtractor[] = isClientProviderInvocation(invocation)
      ? [{ path: ['url'], encoding: 'url', kind: 'image' }, ...responseGuide.media]
      : responseGuide.media;
    const { binding } = invocation.guide;
    const imageBaseUrl = binding.executor === 'provider-http' &&
      (invocation.capability === 'image.generate' || invocation.capability === 'image.edit')
      ? connection?.baseUrl : undefined;
    const valueTarget = mediaValueTarget(invocation);
    const media = await materializeResults(response, extractors, scope, db, invocation, imageBaseUrl);
    assertAuthScope(scope, invocation.owner);
    return persistCompletedInvocation(invocation, media, scope, db,
      () => recordMediaValue(invocation, valueTarget, response, scope, db));
  } catch (error) {
    assertAuthScope(scope, invocation.owner);
    if (error instanceof MediaInvocationError || error instanceof MediaDownloadError) {
      return {
        ...failure(error.code, error.message, false),
        invocation_id: invocation.id,
      };
    }
    log.warn('sync media materialization failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ...failure('MEDIA_MATERIALIZATION_FAILED', '媒体结果暂时无法保存', false),
      invocation_id: invocation.id,
    };
  }
}

async function resolvePausedRecoveryModel(
  sourceId: string,
  target: { providerId?: string; modelId: string; capability: MediaCapability; sourceAgent?: AgentKind },
  scope: MediaAuthScope,
  db: DbClient,
) {
  const source = await readPaidRecoverySource(sourceId, scope, db);
  const binding = source.guide.binding;
  if (source.state === 'prepared' || binding.executor !== 'provider-http' ||
      !binding.guideProtocol || !binding.sourceAgent || !isByokProviderId(binding.providerId)) return null;
  if (source.modelId !== target.modelId || source.capability !== target.capability ||
      (target.providerId && target.providerId !== binding.providerId) ||
      (target.sourceAgent && target.sourceAgent !== binding.sourceAgent)) {
    throw recoveryTargetMismatch();
  }
  if (!isProviderMediaModelPaused(binding.providerId, source.modelId)) return null;
  const guideProtocol = providerMediaGuideProtocol({ providerId: binding.providerId, modelId: source.modelId, agent: binding.sourceAgent });
  if (!guideProtocol) return null;
  return { id: source.modelId, providerId: binding.providerId, guideDriven: true, sourceAgent: binding.sourceAgent, guideProtocol };
}

async function prepareInvocation(
  providerId: string | undefined,
  modelId: string,
  capability: MediaCapability,
  sourceAgent?: AgentKind,
  guideSource: 'auto' | 'official' = 'auto',
  sourceInvocationId?: string,
  context?: MediaDownloadContext,
): Promise<Record<string, unknown>> {
  const scope = currentAuthScope(context);
  const owner = scope.owner;
  const db = captureMediaDb(scope);
  await ensureOwnerRecovered(scope, db);
  assertAuthScope(scope);
  const models = await runtime().mediaModels.listAvailableMediaModels(capability, {
    skipGateway: !getAppCapabilities().canUseCindyGateway,
    providerId,
  });
  assertAuthScope(scope);
  let matchingModels = models.filter(
    (candidate) => candidate.id === modelId && (!providerId || candidate.providerId === providerId),
  );
  if (!providerId && matchingModels.length === 0 && !modelId.includes('/')) {
    const legacyMatches = models.filter(
      (candidate) => candidate.providerId === 'xd' && candidate.id.slice(candidate.id.lastIndexOf('/') + 1) === modelId,
    );
    if (new Set(legacyMatches.map((candidate) => candidate.id)).size === 1) {
      matchingModels = legacyMatches;
    }
  }
  const availableModel = providerId
    ? matchingModels[0]
    : (matchingModels.find((candidate) => candidate.providerId === 'xd') ??
      matchingModels[0]);
  if (!providerId && availableModel && (availableModel.id !== modelId || matchingModels.length !== 1)) {
    log.warn('legacy media prepare resolved to available model', {
      requestedModelId: modelId,
      resolvedProviderId: availableModel.providerId,
      resolvedModelId: availableModel.id,
      matchingProviderCount: matchingModels.length,
    });
  }
  const paused = !availableModel && isProviderMediaModelPaused(providerId, modelId);
  const pausedRecoveryModel = paused && sourceInvocationId
    ? await resolvePausedRecoveryModel(sourceInvocationId, { providerId, modelId, capability, sourceAgent }, scope, db)
    : null;
  assertAuthScope(scope);
  const model: { id: string; providerId: string; name?: string } | null = availableModel ?? pausedRecoveryModel;
  if (!model) {
    if (capability === 'image.generate' && providerId &&
        getActiveCatalog().providers.some(provider => provider.id === providerId && provider.source === 'user')) {
      return failure('MODEL_NOT_AVAILABLE', '指定供应商的可用生图型号中没有找到目标型号', false, {
        outcomeKnown: true,
        target: { providerId, modelId, ...(sourceAgent && { agent: sourceAgent }) },
        allowedActions: ['inspect_model_connection_and_media_declaration', 'use_another_tool'],
        guidance: '先用 cindy_helper.list_model_providers 核对供应商和型号是否启用，以及型号是否属于所选 runtime 的连接。确认目标连接支持文生图且声明缺失时，用 configure_model_connection 为该型号补齐 mode=image_generation、modalities.input 包含 text、modalities.output 包含 image，再查模型和 Guide。',
      });
    }
    if (paused) return pausedModelFailure();
    return failure('MODEL_NOT_AVAILABLE', '该模型或指定 Provider 当前不可见，或不是请求的媒体类型');
  }
  const resolvedModelId = model.id;
  let protocol = 'gateway';
  let binding: MediaInvocationBinding = { providerId: model.providerId, executor: 'gateway' };
  let preparedConnection: ProviderVideoConnection | undefined;
  let selectedGuide: ResolvedMediaInvocationGuide | undefined;
  let nativeGuideTarget: { providerId: string; agent: AgentKind; modelId: string } | undefined;
  const shared = resolveSharedImageSource(model.providerId);
  if (shared && capability === 'image.generate') {
    protocol = 'openai';
    binding = { providerId: model.providerId, executor: 'provider-image' };
  } else if (model.providerId !== 'xd') {
    const providerModel: Pick<ProviderMediaRuntimeModel,
      'guideDriven' | 'guideProtocol' | 'sourceAgent' | 'sourceAgents' | 'imageProtocol' | 'videoProtocol'
    > | null = pausedRecoveryModel ?? resolveProviderMediaModel(model.providerId, resolvedModelId, capability);
    if (!providerModel) {
      return failure('MODEL_NOT_AVAILABLE', '该第三方媒体模型或执行来源当前不可用');
    }
    if (providerModel.guideDriven) {
      const candidates = providerModel.sourceAgents ?? (providerModel.sourceAgent ? [providerModel.sourceAgent] : []);
      const agent = sourceAgent ?? providerModel.sourceAgent ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!agent) return failure('CONNECTION_AMBIGUOUS', '这个型号有多个实际连接，请选择 source_agent 后再 prepare', false, { source_agents: candidates });
      if (!candidates.includes(agent)) return failure('CONNECTION_UNAVAILABLE', '指定引擎没有这个媒体型号的可用连接');
      const connection = await resolveProviderHttpConnection(model.providerId, resolvedModelId, capability, agent);
      assertAuthScope(scope);
      if (!connection) return failure('CONNECTION_UNAVAILABLE', '指定媒体连接的端点、鉴权或凭证未就绪；请通过模型连接工具处理');
      let resolved: Awaited<ReturnType<MediaInvocationRuntime['mediaModels']['getMediaGuide']>>;
      try { resolved = await runtime().mediaModels.getMediaGuide({ providerId: model.providerId, agent, modelId: resolvedModelId },
        pausedRecoveryModel ? 'official' : guideSource); }
      catch (error) {
        if (error instanceof runtime().mediaModels.MediaGuideCompatibilityError) return failure(error.code, error.message, false, { outcomeKnown: true, allowedActions: GUIDE_FALLBACK_ACTIONS });
        if (error instanceof runtime().ServerApiError) return failure('GUIDE_SERVICE_UNAVAILABLE', '公开调用说明暂时无法读取，请稍后重试；不要改用原始 HTTP', true, { outcomeKnown: true });
        return failure('GUIDE_ACCESS_FAILED', '无法读取这个连接的 Guide，请通过 manage_media_guide 检查当前账号和定义', false, { outcomeKnown: true });
      }
      assertAuthScope(scope);
      connection.assertCurrent();
      if (!resolved && providerModel.guideProtocol) return failure('MODEL_NOT_AVAILABLE', '该企业媒体模型的官方调用说明暂不可用，本次生成未发出；请稍后重试或联系管理员', false,
        { outcomeKnown: true, allowedActions: ['choose_another_model', 'use_another_tool'] });
      if (!resolved) return failure('GUIDE_NOT_AVAILABLE', '没有适用 Guide。请通过 manage_media_guide 根据用户文档、cURL 或提示补齐，再重新 prepare', false,
        { outcomeKnown: true, allowedActions: ['get_or_complete_media_guide'], target: { providerId: model.providerId, agent, modelId: resolvedModelId } });
      selectedGuide = { modelId: resolvedModelId, guide: resolved.value };
      preparedConnection = connection;
      binding = { providerId: model.providerId, executor: 'provider-http', connectionRevision: connection.revision, sourceAgent: agent, guideSource: resolved.source,
        ...(providerModel.guideProtocol ? { guideProtocol: providerModel.guideProtocol } : {}) };
      if (resolved.source === 'official' && resolved.protocol === 'gemini' && connection.imageProtocol === 'gemini') {
        binding = { providerId: model.providerId, executor: 'provider-image', connectionRevision: connection.revision,
          sourceAgent: agent, guideSource: 'official' };
      } else if (resolved.source === 'official' && resolved.protocol === 'openai') {
        if (providerModel.imageProtocol !== 'openai') return failure('GUIDE_NOT_AVAILABLE',
          '公开 Guide 依赖的图片通道不适用于所选连接；请根据接口资料补齐本地 HTTP Guide，再重新 prepare', false,
          { outcomeKnown: true, allowedActions: GUIDE_FALLBACK_ACTIONS });
        binding = { providerId: model.providerId, executor: 'provider-image' };
      } else if (resolved.source === 'official' && isProviderVideoApi(resolved.protocol)) {
        const videoConnection = await resolveProviderVideoConnection(model.providerId, resolvedModelId, agent);
        assertAuthScope(scope);
        if (!videoConnection) return failure('GUIDE_NOT_AVAILABLE',
          '公开 Guide 依赖的视频通道不适用于所选连接；请根据接口资料补齐本地 HTTP Guide，再重新 prepare', false,
          { outcomeKnown: true, allowedActions: GUIDE_FALLBACK_ACTIONS });
        preparedConnection = videoConnection;
        binding = { providerId: model.providerId, executor: 'provider-video', connectionRevision: videoConnection.revision,
          videoProtocol: resolved.protocol, sourceAgent: agent };
      }
    } else if (capability === 'image.generate' || capability === 'image.edit') {
      nativeGuideTarget = { providerId: model.providerId, agent: sourceAgent ?? 'pi', modelId: resolvedModelId };
      protocol = providerModel.imageProtocol ?? 'provider-images';
      binding = { providerId: model.providerId, executor: 'provider-image' };
    } else if (providerModel.videoProtocol) {
      nativeGuideTarget = { providerId: model.providerId, agent: sourceAgent ?? 'pi', modelId: resolvedModelId };
      const connection = await resolveProviderVideoConnection(model.providerId, resolvedModelId);
      assertAuthScope(scope);
      if (!connection) return failure('CONNECTION_UNAVAILABLE', '视频来源的接口或凭证未就绪');
      protocol = providerModel.videoProtocol;
      preparedConnection = connection;
      binding = { providerId: model.providerId, executor: 'provider-video', connectionRevision: connection.revision,
        videoProtocol: providerModel.videoProtocol };
    } else {
      return failure('CAPABILITY_NOT_SUPPORTED', '该第三方 Provider 当前不支持请求的媒体能力');
    }
  } else if (!getAppCapabilities().canUseCindyGateway) {
    return failure('CONNECTION_UNAVAILABLE', '当前账号不能使用 Cindy AI 网关');
  }
  let resolvedGuide: ResolvedMediaInvocationGuide;
  try {
    if (nativeGuideTarget) {
      const resolved = await runtime().mediaModels.getMediaGuide(nativeGuideTarget, guideSource);
      assertAuthScope(scope);
      if (!resolved) return failure('GUIDE_NOT_AVAILABLE', '没有适用 Guide，请通过 manage_media_guide 补齐后重新 prepare', false,
        { target: nativeGuideTarget, outcomeKnown: true, allowedActions: GUIDE_FALLBACK_ACTIONS });
      selectedGuide = { modelId: resolvedModelId, guide: resolved.value };
      if (binding.executor === 'provider-image' || binding.executor === 'provider-video')
        binding = { ...binding, guideSource: resolved.source };
    }
    const shareModelPrefix = shared ? `${shared.providerId}/` : '';
    const guideModelId = shareModelPrefix && resolvedModelId.startsWith(shareModelPrefix)
      ? `openai/${resolvedModelId.slice(shareModelPrefix.length)}` : resolvedModelId;
    resolvedGuide = selectedGuide ?? await runtime().mediaModels.fetchMediaInvocationGuide(guideModelId, protocol);
    assertAuthScope(scope);
  } catch (error) {
    if (error instanceof runtime().ServerApiError && error.code === 'MEDIA_INVOCATION_GUIDE_NOT_FOUND') {
      return failure('GUIDE_NOT_AVAILABLE', '该模型当前没有可用的调用说明', false, {
        outcomeKnown: true,
        allowedActions: GUIDE_FALLBACK_ACTIONS,
      });
    }
    if (error instanceof runtime().mediaModels.MediaGuideCompatibilityError) {
      log.warn('media Guide rejected by current client', {
        modelId: resolvedModelId,
        code: error.code,
        detail: error.detail,
      });
      return failure(error.code, error.message, false, {
        outcomeKnown: true,
        allowedActions: GUIDE_FALLBACK_ACTIONS,
      });
    }
    if (error instanceof runtime().ServerApiError) {
      return failure('GUIDE_SERVICE_UNAVAILABLE', '媒体调用说明暂时无法读取，请稍后重试', true, {
        outcomeKnown: true,
        allowedActions: GUIDE_FALLBACK_ACTIONS,
      });
    }
    throw error;
  }
  const operation = resolvedGuide.guide.operations.find(
    (candidate) => candidate.capability === capability,
  );
  if (!operation && resolvedGuide.guide.unsupportedCapabilities?.includes(capability)) {
    return failure('CLIENT_UPGRADE_REQUIRED', '当前 Cindy 版本不支持该模型这项能力的调用协议，请升级客户端或更换模型。', false, {
      outcomeKnown: true,
      allowedActions: GUIDE_FALLBACK_ACTIONS,
    });
  }
  if (!operation) {
    return failure('CAPABILITY_NOT_SUPPORTED', '该模型的调用协议当前不支持请求的媒体能力', false, {
      outcomeKnown: true,
      allowedActions: GUIDE_FALLBACK_ACTIONS,
    });
  }
  const preparedGuide: PreparedMediaInvocationGuide = {
    modelId: resolvedModelId,
    schemaVersion: resolvedGuide.guide.schemaVersion,
    guideId: resolvedGuide.guide.guideId,
    revision: resolvedGuide.guide.revision,
    ...operation,
    binding,
  };
  await pruneInvocations(scope, db);
  assertAuthScope(scope);
  const receipt = sourceInvocationId ? await preparePaidReceipt(preparedGuide, sourceInvocationId, scope, db, preparedConnection) : undefined;
  if ((await countMediaInvocations(owner, db, receipt !== undefined)) >= MAX_INVOCATIONS) {
    return failure('TOO_MANY_INVOCATIONS', '媒体任务数量已达上限，请等待现有任务完成后重试');
  }
  assertAuthScope(scope);
  const id = randomUUID();
  const createdAt = Date.now();
  await createMediaInvocation(
    {
      id,
      owner,
      guide: preparedGuide,
      createdAt,
      receipt,
    },
    db,
    activeFence(scope),
  );
  assertAuthScope(scope);
  return {
    ok: true,
    status: receipt ? 'pending' : 'prepared',
    invocation_id: id,
    provider_id: model.providerId,
    model_id: resolvedModelId,
    model_name: model.name ?? model.id,
    capability,
    guide_revision: preparedGuide.revision,
    guide_source: 'guideSource' in binding ? binding.guideSource ?? 'official' : 'official',
    ...('sourceAgent' in binding && binding.sourceAgent ? { source_agent: binding.sourceAgent } : {}),
    instructions: preparedGuide.instructions,
    input_schema: preparedGuide.inputSchema,
    example_body: preparedGuide.exampleBody,
    official_docs: preparedGuide.officialDocs,
    ...(receipt ? { source_invocation_id: sourceInvocationId, next_action: preparedGuide.response.mode === 'sync' ? 'request' : 'poll' } : {}),
    guidance: receipt
      ? '原付费回执已绑定到本次固定 Guide。直接按 next_action 调 request（body={}）或 poll，走现有权限与交付流程，不会再次提交生成。'
      : '按 instructions/input_schema 组装 body。调用和附件交接须走当前任务权限；不要添加 model、endpoint、headers 或凭证。Guide 已固定，换说明必须重新 prepare；pending、结果未知或已生成未交付时继续原 invocation，不要重复生成。',
  };
}

async function requireInvocation(id: string, context?: MediaDownloadContext): Promise<StoredMediaInvocation> {
  const scope = currentAuthScope(context);
  const owner = scope.owner;
  const db = captureMediaDb(scope);
  await ensureOwnerRecovered(scope, db);
  assertAuthScope(scope);
  await pruneInvocations(scope, db);
  assertAuthScope(scope);
  const invocation = await getMediaInvocation(id, owner, db);
  assertAuthScope(scope);
  if (!invocation)
    throw new MediaInvocationError('INVOCATION_NOT_FOUND', '调用已过期或不存在，请重新 prepare');
  return invocation;
}

export async function readMediaInvocationBinding(
  invocationId: string,
  context?: MediaDownloadContext,
): Promise<MediaInvocationBinding | null> {
  try {
    return structuredClone((await requireInvocation(invocationId, context)).guide.binding);
  } catch (error) {
    if (error instanceof MediaInvocationError && error.code === 'INVOCATION_NOT_FOUND') return null;
    throw error;
  }
}

async function readPaidRecoverySource(sourceId: string, scope: MediaAuthScope, db: DbClient): Promise<StoredMediaInvocation> {
  const source = await getMediaInvocation(sourceId, scope.owner, db);
  assertAuthScope(scope);
  if (activeInvocations.has(`${scope.owner}:${sourceId}`)) throw new MediaInvocationError('MEDIA_INVOCATION_BUSY', '原调用仍在进行，请等待后 prepare');
  if (!source) throw new MediaInvocationError('INVOCATION_NOT_FOUND', '原调用不存在或不属于当前账号');
  return source;
}

function recoveryTargetMismatch(): MediaInvocationError {
  return new MediaInvocationError('RECOVERY_TARGET_MISMATCH', '复用回执必须保持原 provider、模型、能力和实际连接；请恢复原连接后重新 prepare');
}

async function preparePaidReceipt(
  guide: PreparedMediaInvocationGuide,
  sourceId: string,
  scope: MediaAuthScope,
  db: DbClient,
  targetConnection?: Pick<ProviderVideoConnection, 'revision' | 'matchesRevision'>,
): Promise<{ taskId?: string; responseJson: string }> {
  const source = await readPaidRecoverySource(sourceId, scope, db);
  assertAuthScope(scope);
  const targetBinding = guide.binding;
  const sourceBinding = source.guide.binding;
  if (source.modelId !== guide.modelId || source.capability !== guide.capability ||
      (sourceBinding.executor !== 'provider-http' && sourceBinding.executor !== 'provider-video') ||
      (targetBinding.executor !== 'provider-http' && targetBinding.executor !== 'provider-video') ||
      sourceBinding.executor !== targetBinding.executor ||
      sourceBinding.providerId !== targetBinding.providerId || sourceBinding.sourceAgent !== targetBinding.sourceAgent ||
      !connectionMatchesRevision(targetConnection, targetBinding.connectionRevision, sourceBinding.connectionRevision)) {
    throw recoveryTargetMismatch();
  }
  if (!['pending', 'unknown', 'failed'].includes(source.state)) throw new MediaInvocationError('RECOVERY_NOT_AVAILABLE', '原调用尚未提交或已经交付；请继续原调用');
  const receipt = readMediaInvocationReceipt(source.responseJson);
  let taskId: string | undefined;
  let responseJson: string;
  if (guide.response.mode === 'sync') {
    const result = receipt.result ?? receipt.poll ?? receipt.submission;
    if (result === undefined) throw new MediaInvocationError('RECOVERY_NOT_AVAILABLE', '没有已保存的上游回执，无法恢复；不要重新生成');
    responseJson = receipt.valueTarget
      ? serializeMediaInvocationReceipt({ ...receiptValueTarget(receipt), result }) : JSON.stringify(result);
  } else {
    const submission = receipt.submission !== undefined ? receipt.submission
      : source.guide.response.mode === 'sync' ? receipt.result : undefined;
    taskId = submission !== undefined
      ? taskIdFrom(valuesAtPath(submission, guide.response.taskIdPath))
      : source.taskId;
    if (!taskId) throw new MediaInvocationError('RECOVERY_NOT_AVAILABLE', '修正后的 Guide 仍未从原回执取得任务编号，请继续补齐 Guide；不要重新生成');
    const poll = taskId === source.taskId ? receipt.result ?? receipt.poll : undefined;
    const status = upstreamStatus(valuesAtPath(poll, guide.response.poll.statusPath)[0]);
    const result = status && guide.response.poll.successValues.includes(status) ? poll : undefined;
    responseJson = serializeMediaInvocationReceipt({ ...receiptValueTarget(receipt), submission, poll: result === undefined ? poll : undefined, result });
  }
  return { taskId, responseJson };
}

async function submitInvocation(
  invocation: StoredMediaInvocation,
  body: Record<string, unknown>,
  context?: MediaDownloadContext,
  sessionId?: string,
  observeResponse?: (response: unknown) => void,
  settlementObserver?: VideoSettlementObserver,
): Promise<Record<string, unknown>> {
  const scope = currentAuthScope(context);
  assertAuthScope(scope, invocation.owner);
  const db = captureMediaDb(scope);
  if (invocation.state === 'complete') {
    return completedInvocationResult(invocation);
  }
  if (
    invocation.state === 'pending' &&
    isClientProviderInvocation(invocation) &&
    invocation.responseJson
  ) {
    const media = persistedResponse(invocation);
    if (!media || typeof media !== 'object' || Array.isArray(media)) {
      return failure('MEDIA_RESULT_INVALID', '第三方媒体调用保存的结果不合法');
    }
    if ('url' in media) {
      if (typeof media.url === 'string' && media.url.startsWith('/') && !media.url.startsWith('//')) {
        return { ...failure('MEDIA_RESULT_INVALID', '这份回执只有相对路径，无法确认原供应商源站。已保留原结果，请勿重复生成', false),
          invocation_id: invocation.id };
      }
      return materializeSyncInvocation(invocation, media, scope, db);
    }
    const renewed = await touchPendingProviderReceiptBlobs(invocation, media as Record<string, unknown>, scope, db);
    assertAuthScope(scope, invocation.owner);
    if (!renewed) {
      return failure('MEDIA_MATERIALIZATION_FAILED', '媒体结果暂时无法确认本地文件，已保留原调用记录', false, {
        invocation_id: invocation.id,
      });
    }
    return persistCompletedInvocation(
      invocation,
      media as Record<string, unknown>,
      scope,
      db,
    );
  }
  if (
    invocation.state === 'pending' &&
    invocation.guide.response.mode === 'sync' &&
    invocation.responseJson
  ) {
    let connection: MediaConnection | undefined;
    if (usesProviderReceipt(invocation)) {
      connection = await resolveInvocationConnection(invocation);
      scope.assertSourceCurrent = connection.assertCurrent;
      assertAuthScope(scope, invocation.owner);
    }
    return materializeSyncInvocation(invocation, persistedResponse(invocation), scope, db, connection);
  }
  if (invocation.state !== 'prepared') {
    return failure(
      'INVOCATION_ALREADY_USED',
      `该 invocation 当前状态为 ${invocation.state}；付费提交不可重复执行`,
    );
  }
  if (Date.now() - invocation.createdAt > PREPARED_INVOCATION_TTL_MS) {
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'prepared',
        to: 'failed',
      },
      db,
      ledgerFence(scope, invocation.owner),
    );
    assertAuthScope(scope, invocation.owner);
    return failure('INVOCATION_EXPIRED', '调用准备已超过 5 分钟，请重新查询模型并 prepare');
  }
  const inputIssue = strictInputIssue(invocation.guide, body);
  if (inputIssue) return inputIssue;
  if (isClientProviderInvocation(invocation)) {
    return submitProviderInvocation(invocation, body, scope, db);
  }
  const models = await runtime().mediaModels.listAvailableMediaModels(invocation.capability, {
    skipGateway: !getAppCapabilities().canUseCindyGateway,
    providerId: invocation.guide.binding.providerId,
  });
  assertAuthScope(scope, invocation.owner);
  const availableModel = models.find((model) => model.providerId === invocation.guide.binding.providerId && model.id === invocation.modelId);
  if (!availableModel) {
    if (isProviderMediaModelPaused(invocation.guide.binding.providerId, invocation.modelId)) return pausedModelFailure();
    return failure('MODEL_NOT_AVAILABLE', '该模型已下架或被停用，本次生成未发出');
  }
  let validatedBody = body;
  const videoProtocol = invocation.guide.binding.executor === 'provider-video'
    ? invocation.guide.binding.videoProtocol : undefined;
  if (isClientVideoInvocation(invocation)) {
    try { validateCustomVideoBody(body, invocation.capability === 'video.image_to_video', videoProtocol, invocation.modelId); }
    catch (error) { throw new MediaInvocationError('REQUEST_INVALID', (error as Error).message); }
  }
  const requestBody = await prepareRequestBody(validatedBody, invocation.guide);
  assertAuthScope(scope, invocation.owner);
  if (isClientVideoInvocation(invocation)) {
    const { model: _injectedModel, ...videoBody } = requestBody;
    try { validateCustomVideoBody(videoBody, invocation.capability === 'video.image_to_video', videoProtocol, invocation.modelId); }
    catch (error) { throw new MediaInvocationError('REQUEST_INVALID', (error as Error).message); }
  }
  let connection: MediaConnection;
  try {
    connection = await resolveInvocationConnection(invocation);
    assertAuthScope(scope, invocation.owner);
  } catch (error) {
    if (error instanceof MediaInvocationError) {
      return failure(error.code, error.message, error.code === 'CONNECTION_UNAVAILABLE', {
        outcomeKnown: true,
      });
    }
    throw error;
  }
  if (connection.requestModelId && invocation.guide.request.bodyModelPath) {
    setObjectPath(requestBody, invocation.guide.request.bodyModelPath, connection.requestModelId);
  }
  const trackSettlement = settlementObserver && invocation.guide.binding.providerId === 'xd' &&
    invocation.capability.startsWith('video.') && invocation.guide.response.mode === 'async';
  const finalBilling: { projection?: GatewayVideoBillingProjection; target?: GatewayVideoBillingTarget } = {};
  const recordBilling = invocation.guide.binding.providerId === 'xd'
    ? await runtime().prepareGatewayMediaBilling({ model: invocation.modelId, sessionId, db,
        ...(scope.downloadContext?.assertProfileWritable
          ? { preSend: () => scope.downloadContext?.assertProfileWritable?.() } : {}),
        ...(trackSettlement ? { onVideoFinal: async (projection, target) => {
          finalBilling.projection = projection;
          finalBilling.target = target;
        } } : {}),
      })
    : undefined;
  try {
    const valueTarget = await captureMediaValueTarget(invocation, scope, db, sessionId, availableModel.name);
    assertAuthScope(scope, invocation.owner);
    const claimed = await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'prepared',
        to: 'submitting',
      },
      db,
      activeFence(scope, invocation.owner),
    );
    if (!claimed) {
      const current = await getMediaInvocation(invocation.id, invocation.owner, db);
      assertAuthScope(scope, invocation.owner);
      return failure(
        'INVOCATION_ALREADY_USED',
        `该 invocation 当前状态为 ${current?.state ?? 'unknown'}；付费提交不可重复执行`,
      );
    }
    try {
      assertAuthScope(scope, invocation.owner);
    } catch (error) {
      return rollbackUnsubmittedInvocation(invocation, scope, db, error);
    }
    let dispatchDeferred: MediaDownloadError | undefined;
    let response: unknown;
    try {
      response = await dispatchRequest({
        invocationId: invocation.id,
        providerId: invocation.guide.binding.providerId,
        modelId: invocation.modelId,
        capability: invocation.capability,
        connection,
        method: invocation.guide.request.method,
        path: submitPath(invocation.guide, connection),
        headers: invocation.guide.request.headers,
        body: requestBody,
        bodyEncoding: invocation.guide.request.bodyEncoding,
        multipartFiles: invocation.guide.request.multipartFiles,
        timeoutMs: invocation.guide.request.timeoutMs,
        maxResponseBytes: invocation.guide.request.maxResponseBytes,
        operation: 'submit',
        errorRule: invocation.guide.response.errorPath,
        beforeDispatch: () => {
          try {
            assertAuthScope(scope, invocation.owner);
          } catch (error) {
            if (error instanceof MediaDownloadError) dispatchDeferred = error;
            throw error;
          }
        },
        recordBilling,
      });
    } catch (error) {
      if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
      if (dispatchDeferred && error === dispatchDeferred) {
        return rollbackUnsubmittedInvocation(invocation, scope, db, dispatchDeferred);
      }
      const expected = error instanceof MediaInvocationError ? error : null;
      const notSubmitted = expected?.code === 'REQUEST_BUILD_FAILED' || expected?.code === 'MODEL_NOT_AVAILABLE' ||
        expected?.code === 'MODEL_PAUSED' || expected?.code === 'CONNECTION_CHANGED';
      const restored = await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'submitting',
          to: notSubmitted ? 'prepared' : expected?.outcomeUnknown ? 'unknown' : 'failed',
        },
        db,
        ledgerFence(scope, invocation.owner),
      ).catch(() => false);
      if (expected) {
        if (expected.outcomeUnknown) return submissionOutcomeUnknown(expected.message, expected.httpStatus);
        if (notSubmitted && restored) {
          return failure(expected.code, `${expected.message}；同一 invocation_id 可直接再次 request`, true, {
            outcomeKnown: true,
          });
        }
        return failure(expected.code, expected.message, false, { outcomeKnown: true,
          invocation_id: invocation.id,
          ...(expected.httpStatus !== undefined ? { http_status: expected.httpStatus } : {}),
        });
      }
      log.warn('media submission failed', {
        operation: 'submit_invocation',
        stage: 'dispatch_request',
        invocationId: invocation.id,
        diagnosticCode: receiptDiagnosticCode(error),
      });
      return failure('INTERNAL', '媒体任务提交失败');
    }
    try {
      observeResponse?.(response);
    } catch (error) {
      if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
      log.warn('media receipt handling failed', {
        operation: 'submit_invocation',
        stage: 'observe_response',
        invocationId: invocation.id,
        diagnosticCode: receiptDiagnosticCode(error),
      });
    }
    if (invocation.guide.response.mode === 'sync') {
      let responseJson: string;
      try {
        responseJson = valueTarget
          ? serializeMediaInvocationReceipt({ valueTarget, result: response }) : JSON.stringify(response);
      } catch (error) {
        if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
        log.warn('media receipt handling failed', {
          operation: 'submit_invocation',
          stage: 'serialize_sync_receipt',
          invocationId: invocation.id,
          diagnosticCode: receiptDiagnosticCode(error),
        });
        await transitionMediaInvocation(
          {
            id: invocation.id,
            owner: invocation.owner,
            from: 'submitting',
            to: 'unknown',
          },
          db,
          ledgerFence(scope, invocation.owner),
        ).catch(() => false);
        return submissionOutcomeUnknown(
          '上游结果已生成，但本地未能序列化结果；不要自动重提',
        );
      }
      let persisted = false;
      try {
        persisted = await transitionMediaInvocation(
          {
            id: invocation.id,
            owner: invocation.owner,
            from: 'submitting',
            to: 'pending',
            responseJson,
          },
          db,
          ledgerFence(scope, invocation.owner),
        );
      } catch (error) {
        if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
        log.warn('media receipt handling failed', {
          operation: 'submit_invocation',
          stage: 'persist_sync_receipt',
          invocationId: invocation.id,
          diagnosticCode: receiptDiagnosticCode(error),
        });
        await transitionMediaInvocation(
          {
            id: invocation.id,
            owner: invocation.owner,
            from: 'submitting',
            to: 'unknown',
          },
          db,
          ledgerFence(scope, invocation.owner),
        ).catch(() => false);
        return submissionOutcomeUnknown(
          '上游结果已生成，但本地未能保存结果；不要自动重提',
        );
      }
      if (!persisted) {
        return submissionOutcomeUnknown(
          '上游结果已生成，但本地未能保存结果；不要自动重提',
        );
      }
      try {
        connection.assertCurrent?.();
      } catch (error) {
        if (error instanceof MediaInvocationError) {
          return failure(error.code, error.message, false, {
            outcomeKnown: true,
            invocation_id: invocation.id,
          });
        }
        throw error;
      }
      scope.assertSourceCurrent = connection.assertCurrent;
      assertAuthScope(scope, invocation.owner);
      return materializeSyncInvocation(
        { ...invocation, state: 'pending', responseJson },
        response,
        scope,
        db,
        connection,
      );
    }
    let providerReceipt: string | undefined;
    let taskId: string | undefined;
    try {
      providerReceipt = usesProviderReceipt(invocation)
        ? serializeMediaInvocationReceipt({ ...(valueTarget ? { valueTarget } : {}), submission: response }) : undefined;
      taskId = taskIdFrom(valuesAtPath(response, invocation.guide.response.taskIdPath));
    } catch (error) {
      if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
      log.warn('media receipt handling failed', {
        operation: 'submit_invocation',
        stage: 'extract_async_receipt',
        invocationId: invocation.id,
        diagnosticCode: receiptDiagnosticCode(error),
      });
      await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'submitting',
          to: 'unknown',
        },
        db,
        ledgerFence(scope, invocation.owner),
      ).catch(() => false);
      return submissionOutcomeUnknown(
        '上游任务已创建，但本地未能解析回执；不要自动重提',
      );
    }
    if (!taskId) {
      try {
        await transitionMediaInvocation(
          {
            id: invocation.id,
            owner: invocation.owner,
            from: 'submitting',
            to: 'unknown',
            responseJson: providerReceipt,
          },
          db,
          ledgerFence(scope, invocation.owner),
        );
      } catch (error) {
        if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
        log.warn('media receipt handling failed', {
          operation: 'submit_invocation',
          stage: 'persist_taskless_unknown_receipt',
          invocationId: invocation.id,
          diagnosticCode: receiptDiagnosticCode(error),
        });
        await transitionMediaInvocation(
          {
            id: invocation.id,
            owner: invocation.owner,
            from: 'submitting',
            to: 'unknown',
          },
          db,
          ledgerFence(scope, invocation.owner),
        ).catch(() => false);
      }
      return submissionOutcomeUnknown(
        '上游响应没有任务 id，无法确认任务状态；不要自动重提',
      );
    }
    let responseJson = providerReceipt;
    const projection = finalBilling.projection;
    if (settlementObserver && projection?.mode === 'final' && projection.settlement && finalBilling.target) {
      const guide = invocation.guide.response.poll;
      const task = videoSettlementTask({ owner: scope.dbOwnerId, baseUrl: connection.baseUrl,
        path: `${connection.pathPrefix ?? ''}${guide.path}`, method: guide.method, taskId,
        model: connection.requestModelId ?? invocation.modelId });
      const binding = task && videoSettlementBinding(task, finalBilling.target);
      if (binding) {
        try {
          assertLedgerAuthority(scope, invocation.owner);
          if (await settlementObserver.register(binding, projection)) {
            responseJson = serializeMediaInvocationReceipt({ settlementRef: projection.settlement.ref });
          }
        } catch {
          log.warn('Video settlement registration unsuccessful');
        }
      }
    }
    let persisted = false;
    try {
      persisted = await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'submitting',
          to: 'pending',
          taskId,
          responseJson,
        },
        db,
        ledgerFence(scope, invocation.owner),
      );
    } catch (error) {
      if (ledgerAuthorityLost(scope, invocation.owner)) return ledgerAuthorityLostResult(invocation.id);
      log.warn('media receipt handling failed', {
        operation: 'submit_invocation',
        stage: 'persist_async_receipt',
        invocationId: invocation.id,
        diagnosticCode: receiptDiagnosticCode(error),
      });
      await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'submitting',
          to: 'unknown',
          responseJson,
        },
        db,
        ledgerFence(scope, invocation.owner),
      ).catch(() => false);
      return submissionOutcomeUnknown(
        '上游任务已创建，但本地未能保存任务 id；不要自动重提',
      );
    }
    if (!persisted) {
      return submissionOutcomeUnknown(
        '上游任务已创建，但本地未能保存任务 id；不要自动重提',
      );
    }
    try {
      connection.assertCurrent?.();
    } catch (error) {
      if (error instanceof MediaInvocationError) {
        return failure(error.code, error.message, false, {
          outcomeKnown: true,
          invocation_id: invocation.id,
        });
      }
      throw error;
    }
    assertAuthScope(scope, invocation.owner);
    return {
      ok: true,
      status: 'pending',
      invocation_id: invocation.id,
      recommended_poll_after_ms: invocation.guide.response.poll.recommendedIntervalMs,
    };
  } finally {
    recordBilling?.finish();
  }
}

function pollPath(path: string, taskId: string): string {
  return path.replaceAll('{taskId}', encodeURIComponent(taskId));
}

function pollBody(guide: MediaAsyncPollGuide, taskId: string): Record<string, unknown> | undefined {
  if (guide.method !== 'POST') return undefined;
  const body: Record<string, unknown> = {};
  if (guide.bodyTaskIdPath) setObjectPath(body, guide.bodyTaskIdPath, taskId);
  return body;
}

async function materializeAsyncInvocation(
  invocation: StoredMediaInvocation,
  response: unknown,
  scope: MediaAuthScope,
  db: DbClient,
): Promise<Record<string, unknown>> {
  const responseGuide = invocation.guide.response;
  if (responseGuide.mode !== 'async') {
    throw new MediaInvocationError('MEDIA_RESULT_INVALID', '异步媒体调用缺少轮询响应说明');
  }
  try {
    if (isClientVideoInvocation(invocation)) (await resolveInvocationConnection(invocation)).assertCurrent?.();
    const valueTarget = mediaValueTarget(invocation);
    const media = await materializeResults(response, responseGuide.poll.media, scope, db, invocation);
    assertAuthScope(scope, invocation.owner);
    return persistCompletedInvocation(invocation, media, scope, db,
      () => recordMediaValue(invocation, valueTarget, response, scope, db));
  } catch (error) {
    assertAuthScope(scope, invocation.owner);
    if (error instanceof MediaInvocationError || error instanceof MediaDownloadError) {
      return {
        ...failure(error.code, error.message, false),
        invocation_id: invocation.id,
      };
    }
    log.warn('async media materialization failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ...failure('MEDIA_MATERIALIZATION_FAILED', '媒体结果暂时无法保存', false),
      invocation_id: invocation.id,
    };
  }
}

async function pollInvocation(
  invocation: StoredMediaInvocation,
  context?: MediaDownloadContext,
  refreshExpiredUrl = false,
  observeResponse?: (response: unknown) => void,
  settlementObserver?: VideoSettlementObserver,
): Promise<Record<string, unknown>> {
  const scope = currentAuthScope(context);
  assertAuthScope(scope, invocation.owner);
  const db = captureMediaDb(scope);
  if (invocation.guide.response.mode !== 'async') {
    return failure('POLL_NOT_SUPPORTED', '同步媒体调用不需要 poll');
  }
  if (invocation.state === 'complete') {
    return completedInvocationResult(invocation);
  }
  if (invocation.state !== 'pending' || !invocation.taskId) {
    return failure('INVOCATION_NOT_PENDING', `该 invocation 当前状态为 ${invocation.state}`);
  }
  const guide = invocation.guide.response.poll;
  const receipt = readMediaInvocationReceipt(invocation.responseJson);
  const settlementRef = receipt.settlementRef;
  const taskSettlementObserver = settlementRef && invocation.guide.binding.providerId === 'xd'
    && invocation.capability.startsWith('video.') ? settlementObserver : undefined;
  if (invocation.guide.binding.executor === 'provider-video' || invocation.guide.binding.executor === 'provider-http') {
    try {
      const connection = await resolveInvocationConnection(invocation);
      assertAuthScope(scope, invocation.owner);
      scope.assertSourceCurrent = connection.assertCurrent;
      scope.taskContent = {
        videoRoute: connection.videoRoute,
        connection: { baseUrl: connection.baseUrl, headers: connection.headers ?? {}, revision: invocation.guide.binding.connectionRevision, assertCurrent: () => assertAuthScope(scope, invocation.owner) },
        taskId: invocation.taskId,
        contentPath: guide.contentPath?.replaceAll('{model}', encodeURIComponent(connection.requestModelId ?? invocation.modelId)),
        ...(invocation.guide.binding.executor === 'provider-video' && invocation.guide.binding.videoProtocol === 'openai-videos'
          ? { resultHosts: videoRelayResultHosts(connection.baseUrl) } : {}),
      };
    }
    catch (error) { return failure('CONNECTION_CHANGED', (error as Error).message); }
  } else if (taskSettlementObserver && guide.contentPath) {
    const connection = await resolveInvocationConnection(invocation);
    assertAuthScope(scope, invocation.owner);
    const task = videoSettlementTask({ owner: scope.dbOwnerId, baseUrl: connection.baseUrl,
      path: `${connection.pathPrefix ?? ''}${guide.path}`, method: guide.method,
      taskId: invocation.taskId, model: connection.requestModelId ?? invocation.modelId });
    const content = videoSettlementTask({ owner: scope.dbOwnerId, baseUrl: connection.baseUrl,
      path: `${connection.pathPrefix ?? ''}${guide.contentPath}`, method: 'GET',
      taskId: invocation.taskId, model: connection.requestModelId ?? invocation.modelId });
    if (task && content) {
      scope.taskContent = {
        connection: { baseUrl: task.gatewayOrigin, headers: { Authorization: `Bearer ${connection.apiKey}` },
          revision: 'gateway', assertCurrent: () => assertAuthScope(scope, invocation.owner) },
        taskId: invocation.taskId,
        contentPath: `${connection.pathPrefix ?? ''}${guide.contentPath}`.replaceAll('{model}', encodeURIComponent(connection.requestModelId ?? invocation.modelId)),
        observeBilling: async projection => {
          assertLedgerAuthority(scope, invocation.owner);
          await taskSettlementObserver.observe(task, projection).catch(() => log.warn('Video settlement observation unsuccessful'));
        },
      };
    }
  }
  const hasSavedResult = receipt.result !== undefined;
  if (hasSavedResult && !refreshExpiredUrl) {
    observeResponse?.(persistedResponse(invocation));
    await transitionMediaInvocation(
      {
        id: invocation.id,
        owner: invocation.owner,
        from: 'pending',
        to: 'pending',
      },
      db,
      ledgerFence(scope, invocation.owner),
    );
    assertAuthScope(scope, invocation.owner);
    const restored = await materializeAsyncInvocation(invocation, persistedResponse(invocation), scope, db);
    if (restored.errorCode !== 'MEDIA_DOWNLOAD_URL_EXPIRED') return restored;
    refreshExpiredUrl = true;
  }
  try {
    let response: unknown;
    for (let attempt = 0; ; attempt += 1) {
      assertAuthScope(scope, invocation.owner);
      try {
        const connection = await resolveInvocationConnection(invocation);
        const settlementTask = taskSettlementObserver ? videoSettlementTask({
            owner: scope.dbOwnerId, baseUrl: connection.baseUrl, path: `${connection.pathPrefix ?? ''}${guide.path}`,
            method: guide.method, taskId: invocation.taskId, model: connection.requestModelId ?? invocation.modelId,
          }) : null;
        response = await dispatchRequest({
          invocationId: invocation.id,
          providerId: invocation.guide.binding.providerId,
          modelId: invocation.modelId,
          capability: invocation.capability,
          connection,
          method: guide.method,
          path: pollPath(connection.videoRoute?.pollPath ?? guide.path, invocation.taskId),
          headers: guide.headers,
          body: pollBody(guide, invocation.taskId),
          timeoutMs: guide.timeoutMs,
          maxResponseBytes: guide.maxResponseBytes,
          operation: 'poll',
          errorRule: guide.errorPath,
          beforeDispatch: () => assertAuthScope(scope, invocation.owner),
          ...(settlementTask && taskSettlementObserver ? { recordBilling: async (response: Response) => {
            assertLedgerAuthority(scope, invocation.owner);
            await taskSettlementObserver.observe(settlementTask, readGatewayVideoBilling(response));
          } } : {}),
        });
        break;
      } catch (error) {
        if (error instanceof MediaUpstreamFailure && error.code === 'UPSTREAM_TASK_FAILED') {
          assertLedgerAuthority(scope, invocation.owner);
          throw error;
        }
        assertAuthScope(scope, invocation.owner);
        if (!refreshExpiredUrl || attempt >= 2 ||
            !(error instanceof MediaInvocationError) || error.code !== 'POLL_UNAVAILABLE') {
          throw error;
        }
        await delay(250 * (attempt + 1), undefined, { signal: context?.signal });
      }
    }
    assertLedgerAuthority(scope, invocation.owner);
    observeResponse?.(response);
    const status = upstreamStatus(valuesAtPath(response, guide.statusPath)[0]);
    if (guide.successValues.includes(status)) {
      if (hasSavedResult) {
        assertAuthScope(scope, invocation.owner);
        return materializeAsyncInvocation(invocation, response, scope, db);
      }
      const responseJson = settlementRef || usesProviderReceipt(invocation)
        ? serializeMediaInvocationReceipt({ settlementRef, ...receiptValueTarget(receipt), submission: receipt.submission, result: response }) : JSON.stringify(response);
      const persisted = await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'pending',
          to: 'pending',
          responseJson,
        },
        db,
        ledgerFence(scope, invocation.owner),
      );
      assertAuthScope(scope, invocation.owner);
      if (!persisted) {
        const current = await getMediaInvocation(invocation.id, invocation.owner, db);
        assertAuthScope(scope, invocation.owner);
        if (current?.state === 'complete' && current.responseJson) {
          return completedInvocationResult(current);
        }
        if (current?.state === 'pending' && readMediaInvocationReceipt(current.responseJson).result !== undefined) {
          return materializeAsyncInvocation(
            current,
            persistedResponse(current),
            scope,
            db,
          );
        }
        return failure('POLL_UNAVAILABLE', '上游结果已生成，但本地未能保存结果', true);
      }
      const downloaded = await materializeAsyncInvocation(
        { ...invocation, responseJson },
        response,
        scope,
        db,
      );
      if (downloaded.errorCode === 'MEDIA_DOWNLOAD_URL_EXPIRED' && !refreshExpiredUrl) {
        return pollInvocation({ ...invocation, responseJson }, context, true, observeResponse, settlementObserver);
      }
      return downloaded;
    }
    if (hasSavedResult) {
      assertAuthScope(scope, invocation.owner);
      return failure('MEDIA_DOWNLOAD_FAILED', '暂时无法刷新下载地址，已保留原生成结果', false, {
        invocation_id: invocation.id,
      });
    }
    const responseJson = usesProviderReceipt(invocation)
      ? serializeMediaInvocationReceipt({ ...receiptValueTarget(receipt), submission: receipt.submission, poll: response }) : undefined;
    if (guide.failureValues.includes(status)) {
      await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'pending',
          to: 'failed',
          responseJson,
        },
        db,
        ledgerFence(scope, invocation.owner),
      );
      assertAuthScope(scope, invocation.owner);
      return failure('UPSTREAM_TASK_FAILED', `上游媒体任务失败，状态: ${status || 'unknown'}`);
    }
    if (responseJson !== undefined && responseJson !== invocation.responseJson) {
      const saved = await transitionMediaInvocation({ id: invocation.id, owner: invocation.owner,
        from: 'pending', to: 'pending', responseJson }, db, ledgerFence(scope, invocation.owner));
      assertAuthScope(scope, invocation.owner);
      if (!saved) return failure('POLL_UNAVAILABLE', '原任务回执未能保存，请继续查询原调用', true);
    }
    assertAuthScope(scope, invocation.owner);
    return {
      ok: true,
      status: 'pending',
      invocation_id: invocation.id,
      upstream_status: status || 'unknown',
      recommended_poll_after_ms: guide.recommendedIntervalMs,
    };
  } catch (error) {
    if (error instanceof MediaUpstreamFailure && error.code === 'UPSTREAM_TASK_FAILED') {
      assertLedgerAuthority(scope, invocation.owner);
      if (hasSavedResult) {
        assertAuthScope(scope, invocation.owner);
        return failure('MEDIA_DOWNLOAD_FAILED', '暂时无法刷新下载地址，已保留原生成结果', false, {
          invocation_id: invocation.id,
        });
      }
      await transitionMediaInvocation(
        {
          id: invocation.id,
          owner: invocation.owner,
          from: 'pending',
          to: 'failed',
          responseJson: usesProviderReceipt(invocation)
            ? serializeMediaInvocationReceipt({ ...receiptValueTarget(receipt), submission: receipt.submission, poll: error.payload }) : undefined,
        },
        db,
        ledgerFence(scope, invocation.owner),
      );
      assertAuthScope(scope, invocation.owner);
      return failure('UPSTREAM_TASK_FAILED', error.message, false, {
        invocation_id: invocation.id,
        ...(error.httpStatus !== undefined ? { http_status: error.httpStatus } : {}),
      });
    }
    assertAuthScope(scope, invocation.owner);
    if (error instanceof MediaDownloadError) return failure(error.code, error.message, false);
    if (error instanceof MediaInvocationError) {
      return failure(
        error.code,
        error.message,
        error.code !== 'CONNECTION_CHANGED' && !hasSavedResult && error.pollRetryable !== false,
        error.httpStatus !== undefined ? { http_status: error.httpStatus } : {},
      );
    }
    return failure('POLL_UNAVAILABLE', '媒体任务状态查询失败', !hasSavedResult);
  }
}

function strictInputIssue(guide: PreparedMediaInvocationGuide, body: Record<string, unknown>): Record<string, unknown> | null {
  if (guide.strictInput !== true) return null;
  let validate: ReturnType<ReturnType<typeof getSharedMcpJsonSchemaValidator>['getValidator']>;
  try {
    validate = getSharedMcpJsonSchemaValidator().getValidator(guide.inputSchema);
  } catch {
    return failure('GUIDE_INVALID', '调用说明的 input_schema 无法编译，本次请求未发出、不产生费用', false, {
      outcomeKnown: true,
      allowedActions: GUIDE_FALLBACK_ACTIONS,
    });
  }
  const result = validate(body);
  if (result.valid) return null;
  return failure('REQUEST_INVALID', `请求 body 不符合 input_schema：${result.errorMessage}；本次请求未发出、不产生费用，按 input_schema 修改后可用同一 invocation_id 再次 request`, false, {
    outcomeKnown: true,
  });
}

export interface ResolveLocalMediaPathOptions {
  restrictedToSessionId?: string;
}

export async function callCindyMedia(
  request: CindyMediaToolRequest,
  context?: MediaDownloadContext,
  sessionId?: string,
  observeResponse?: (response: unknown) => void,
  settlementObserver?: VideoSettlementObserver,
  resolveOptions?: ResolveLocalMediaPathOptions,
): Promise<Record<string, unknown>> {
  try {
    if (request.action === 'resolve_local_path') {
      const scope = currentAuthScope(context);
      const db = captureMediaDb(scope);
      const restrictedToSessionId = resolveOptions?.restrictedToSessionId;
      let resolved: { absPath: string; mimeType: string };
      let authInput: LocalMediaPathAuthInput;
      let fileKind: 'blob' | 'image-cache' | 'video-cache';
      try {
        if (request.url.startsWith('cindy-media://')) {
          const parsedBlob = runtime().blobStore.parseBlobUrl(request.url);
          if (!parsedBlob) throw new Error('invalid cindy-media url');
          resolved = runtime().blobStore.resolveSafe(request.url);
          authInput = {
            kind: 'blob',
            url: request.url,
            hash: parsedBlob.hash,
            ext: parsedBlob.ext,
            mimeType: resolved.mimeType,
            ...(restrictedToSessionId ? { restrictedToSessionId } : {}),
          };
          fileKind = 'blob';
        } else if (request.url.startsWith('xdt-image://')) {
          resolved = runtime().localPathAccess.resolveImageCache(request.url);
          if (runtime().localPathAccess.isReservedImageUrl(request.url)) {
            authInput = {
              kind: 'reserved-image',
              url: request.url,
              ...(sessionId ? { currentSessionId: sessionId } : {}),
              ...(restrictedToSessionId ? { restrictedToSessionId } : {}),
            };
          } else {
            const parsedSession = runtime().localPathAccess.parseSessionImageUrl(request.url);
            if (!parsedSession) throw new Error('invalid xdt-image url');
            authInput = {
              kind: 'session-image',
              url: request.url,
              urlSessionId: parsedSession.sessionId,
              ...(restrictedToSessionId ? { restrictedToSessionId } : {}),
            };
          }
          fileKind = 'image-cache';
        } else if (request.url.startsWith('xdt-video://')) {
          resolved = videoRuntime().videoCache.resolveSafe(request.url);
          authInput = {
            kind: 'video',
            url: request.url,
            ...(sessionId ? { currentSessionId: sessionId } : {}),
            ...(restrictedToSessionId ? { restrictedToSessionId } : {}),
          };
          fileKind = 'video-cache';
        } else {
          return failure(
            'INVALID_INPUT',
            'url 必须是 cindy-media://、xdt-image:// 或 xdt-video:// 受管地址',
          );
        }
      } catch {
        return failure(
          'MEDIA_REFERENCE_INVALID',
          '受管媒体地址不合法或无法解析',
        );
      }
      const allowed = await runtime().localPathAccess.authorize(authInput, db);
      assertAuthScope(scope);
      if (!allowed) {
        return failure('MEDIA_FILE_NOT_FOUND', '该受管媒体文件在本机已不存在');
      }
      const contained = await runtime().localPathAccess.verifyContainedFile(
        resolved.absPath,
        fileKind,
        request.url,
      );
      assertAuthScope(scope);
      if (!contained) {
        return failure('MEDIA_FILE_NOT_FOUND', '该受管媒体文件在本机已不存在');
      }
      let mimeType = resolved.mimeType;
      if (fileKind === 'image-cache' && mimeType === 'application/octet-stream') {
        const ext = path.extname(resolved.absPath).slice(1).toLowerCase();
        if (ext) mimeType = mimeOf(ext);
      }
      return {
        ok: true,
        url: request.url,
        local_path: resolved.absPath,
        mime_type: mimeType,
      };
    }
    if (request.action === 'import_image') return failure('PERMISSION_DENIED', '图片导入必须通过当前任务的 Host 授权入口。');
    if (request.action === 'list_models') {
      const capability = request.capability as MediaCapability | undefined;
      const availability = await runtime().mediaModels.listExecutableMediaModels(
        capability ? [capability] : [],
        { skipGateway: !getAppCapabilities().canUseCindyGateway },
      );
      if (availability.models.length === 0 && capability) {
        if (isGuideDeclaredOnlyCapability(capability)) {
          return failure('CAPABILITY_NOT_SUPPORTED', '当前没有模型的调用说明声明这项能力', false, {
            outcomeKnown: true,
            allowedActions: ['choose_another_model', 'use_another_tool'],
            guidance: '这项能力只列出调用说明已明确声明的 Cindy AI 模型，不需要修改模型连接或媒体声明。自带连接的 Guide 已声明这项能力时，直接用它的 provider_id 和 model_id 调 prepare。',
          });
        }
        if (availability.candidateCount === 0) {
          return failure(
            'CAPABILITY_NOT_SUPPORTED',
            '当前没有已启用模型声明支持该媒体能力',
            false,
            { outcomeKnown: true, allowedActions: ['inspect_model_connection_and_media_declaration', 'use_another_tool'],
              guidance: '先通过 cindy_helper.list_model_providers 核对目标供应商是否停用、实际 runtime 的媒体 mode/modalities 是否声明；需要时用 configure_model_connection 补齐，再查模型和 Guide。不要仅为出现候选而开启 Cindy AI，也不要据空清单断言上游模型不能生成媒体。' },
          );
        }
        const upgradeRequired = availability.unavailable.some(
          (item) => item.errorCode === 'CLIENT_UPGRADE_REQUIRED',
        );
        const temporarilyUnavailable = availability.unavailable.some((item) => item.retryable);
        const errorCode = upgradeRequired
          ? 'CLIENT_UPGRADE_REQUIRED'
          : temporarilyUnavailable
            ? 'GUIDE_SERVICE_UNAVAILABLE'
            : 'GUIDE_NOT_AVAILABLE';
        const message = upgradeRequired
          ? '当前 Cindy 版本不支持可用模型的调用协议，请升级客户端或使用其他工具。'
          : temporarilyUnavailable
            ? '媒体调用说明暂时无法读取，请稍后重试或使用其他工具。'
            : '当前没有带可用调用说明的模型支持该媒体能力。';
        return failure(errorCode, message, temporarilyUnavailable, {
          outcomeKnown: true,
          unavailable: availability.unavailable,
          allowedActions: GUIDE_FALLBACK_ACTIONS,
        });
      }
      return {
        ok: true,
        models: availability.models.map((model) => ({
          id: model.id,
          provider_id: model.providerId,
          ...(model.sourceAgent ? { source_agent: model.sourceAgent } : {}),
          ...(model.sourceAgents ? { source_agents: model.sourceAgents } : {}),
          ...(model.name ? { name: model.name } : {}),
          ...(model.mode ? { mode: model.mode } : {}),
        })),
        ...(availability.unavailable.length > 0
          ? {
              unavailable_model_count: availability.unavailable.length,
              unavailable: availability.unavailable,
              guidance: '部分模型当前不可执行；请按目标和原因处理连接、媒体声明或通过 manage_media_guide 补齐 Guide。',
            }
          : {}),
      };
    }
    if (request.action === 'prepare') {
      return await prepareInvocation(
        request.providerId,
        request.modelId,
        request.capability as MediaCapability,
        request.sourceAgent,
        request.guideSource,
        request.sourceInvocationId,
        context,
      );
    }
    const invocation = await requireInvocation(request.invocationId, context);
    const operationKey = `${invocation.owner}:${invocation.id}`;
    if (activeInvocations.has(operationKey)) {
      return failure('MEDIA_INVOCATION_BUSY', '此媒体操作正在进行，请等待当前下载或确认完成', false);
    }
    activeInvocations.add(operationKey);
    try {
      return await (request.action === 'request'
        ? submitInvocation(invocation, request.body, context, sessionId, observeResponse, settlementObserver)
        : pollInvocation(invocation, context, false, observeResponse, settlementObserver));
    } finally {
      activeInvocations.delete(operationKey);
    }
  } catch (error) {
    if (error instanceof MediaInvocationError || error instanceof MediaDownloadError) return failure(error.code, error.message, false, {
      ...(error instanceof MediaInvocationError && error.httpStatus !== undefined ? { http_status: error.httpStatus } : {}),
      ...(error instanceof MediaDownloadError && (request.action === 'request' || request.action === 'poll')
        ? { invocation_id: request.invocationId } : {}),
    });
    if (error instanceof runtime().mediaModels.MediaModelCatalogError) {
      log.warn('media model catalog rejected by current client', { detail: error.detail });
      return failure('MODEL_CATALOG_UNAVAILABLE', error.message, true, {
        outcomeKnown: true,
        allowedActions: ['use_another_tool'],
      });
    }
    if (error instanceof runtime().mediaModels.MediaGuideCompatibilityError) {
      return failure(error.code, error.message, false, {
        outcomeKnown: true,
        allowedActions: GUIDE_FALLBACK_ACTIONS,
      });
    }
    if (error instanceof runtime().ServerApiError) {
      return failure('MODEL_ACCESS_UNAVAILABLE', '媒体模型服务暂时不可用，请稍后重试', true, {
        outcomeKnown: true,
        allowedActions: ['use_another_tool'],
      });
    }
    log.warn('media tool call failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return failure('INTERNAL', error instanceof Error ? error.message : '媒体能力调用失败');
  }
}
