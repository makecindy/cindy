import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fsp from 'node:fs/promises';

import {
  GHOST_CINDY_JOB_TTL_MS,
  GHOST_DIRECT_MEDIA_OPERATIONS,
  type GhostDirectMediaOperation,
  type GhostDirectMediaResponse,
} from '../../shared/ghost.js';
import type {
  MediaAsyncPollGuide,
  MediaMultipartFileGuide,
  ResolvedMediaInvocationGuide,
} from '../../shared/mediaInvocation.js';
import { isAudioOnlyWebm } from '@cindy/maker-shared/webm-audio';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import type { GatewayMediaBillingRecorder, GatewayVideoBillingTarget, prepareGatewayMediaBilling } from '../usage/gatewayMediaBilling.js';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from '../usage/gatewayVideoSettlementHeader.js';
import { videoSettlementBinding, videoSettlementTask, type VideoSettlementTask, type VideoSettlementObserver } from '../usage/gatewayVideoSettlementObservation.js';

const DEFAULT_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_GUIDE_REQUEST_BYTES = 128 * 1024 * 1024;
const MAX_GUIDE_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_MULTIPART_BOUNDARY_BYTES = 70;
const MULTIPART_BOUNDARY_LINE_BYTES = 2 + MAX_MULTIPART_BOUNDARY_BYTES + 2;
const MULTIPART_CLOSING_BOUNDARY_BYTES = 2 + MAX_MULTIPART_BOUNDARY_BYTES + 4;
const MAX_REQUEST_MS = 180_000;
const MAX_VIDEO_REFERENCES = 128;
const MANAGED_MEDIA_HASH_RE = /^[a-f0-9]{64}$/;
const IMAGE_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface PluginMediaRequestContext {
  owner: string;
  instance: string;
  sessionId?: string;
  isCurrent(): boolean;
  resolveMedia(hash: string): Promise<string | undefined>;
  writeFence?: () => void;
  beforeDispatch?(): { ok: false; errorCode: string; message: string } | null | undefined;
}

interface Dependencies {
  getConnection(): { baseUrl: string; apiKey: string; onUnauthorized(): void };
  allowsModel(model: string, operation: GhostDirectMediaOperation): boolean;
  getGuide(model: string): Promise<ResolvedMediaInvocationGuide>;
  prepareBilling(input: Parameters<typeof prepareGatewayMediaBilling>[0]): Promise<GatewayMediaBillingRecorder>;
  settlementObserver?: VideoSettlementObserver;
  getSettlementObserver?(): VideoSettlementObserver | undefined;
  send(url: string, init: RequestInit, beforeDispatch?: () => void): Promise<Response>;
}

class PreDispatchRefusalError extends Error {
  constructor(readonly refusal: { ok: false; errorCode: string; message: string }) {
    super(refusal.errorCode);
  }
}

interface VideoReference {
  owner: string;
  instance: string;
  model: string;
  endpoint: string;
  taskId: string;
  poll: MediaAsyncPollGuide;
  expiresAt: number;
  settlementTask?: VideoSettlementTask;
}

function failure(errorCode: string, message: string) {
  return { ok: false as const, errorCode, message };
}

function denied() {
  return failure('PERMISSION_DENIED', '插件或账号未获准调用此媒体操作或模型');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readField(value: unknown, path: string[]): unknown {
  for (const segment of path) {
    const item = record(value);
    value = item && Object.hasOwn(item, segment) ? item[segment] : undefined;
  }
  return value;
}

function withField(body: Record<string, unknown>, path: string[], value: string): Record<string, unknown> | undefined {
  const [key, ...rest] = path;
  const existing = Object.hasOwn(body, key) ? body[key] : undefined;
  if (!rest.length) return existing === undefined || existing === value ? { ...body, [key]: value } : undefined;
  const child = existing === undefined ? {} : record(existing);
  const nested = child && withField(child, rest, value);
  return nested ? { ...body, [key]: nested } : undefined;
}

async function readResponse(response: Response, limit: number): Promise<Buffer | undefined> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
}

function usesInvocationGuide(
  operation: GhostDirectMediaOperation,
): operation is 'image.generate' | 'image.edit' | 'video.generate' {
  return operation === 'image.generate' || operation === 'image.edit' || operation === 'video.generate';
}

type ReadBoundedFileResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: 'too_large' | 'unreadable' };

function sameFileIdentity(
  left: Pick<BigIntStats, 'dev' | 'ino'>,
  right: Pick<BigIntStats, 'dev' | 'ino'>,
): boolean {
  if (left.ino === 0n || left.ino !== right.ino) return false;
  if (left.dev === right.dev) return true;
  return process.platform === 'win32' && (left.dev === 0n || right.dev === 0n);
}

async function readBoundedFile(
  filePath: string,
  maxBytes: number,
  context: PluginMediaRequestContext,
): Promise<ReadBoundedFileResult> {
  if (maxBytes <= 0) return { ok: false, reason: 'too_large' };
  let before: BigIntStats;
  try {
    before = await fsp.lstat(filePath, { bigint: true });
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!context.isCurrent() || context.beforeDispatch?.()) return { ok: false, reason: 'unreadable' };
  if (before.isSymbolicLink() || !before.isFile() || before.size === 0n) {
    return { ok: false, reason: 'unreadable' };
  }
  const maxBigBytes = BigInt(maxBytes);
  if (before.size > maxBigBytes) return { ok: false, reason: 'too_large' };
  let file: Awaited<ReturnType<typeof fsp.open>>;
  try {
    const readFlags = constants.O_RDONLY
      | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0))
      | (constants.O_NONBLOCK ?? 0);
    file = await fsp.open(filePath, readFlags);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const stat = await file.stat({ bigint: true });
    if (!context.isCurrent() || context.beforeDispatch?.()) return { ok: false, reason: 'unreadable' };
    if (
      stat.isSymbolicLink()
      || !stat.isFile()
      || stat.size === 0n
      || !sameFileIdentity(before, stat)
    ) {
      return { ok: false, reason: 'unreadable' };
    }
    if (stat.size > maxBigBytes) return { ok: false, reason: 'too_large' };
    const bytes = new Uint8Array(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const part = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!context.isCurrent() || context.beforeDispatch?.() || part.bytesRead === 0) return { ok: false, reason: 'unreadable' };
      offset += part.bytesRead;
    }
    const afterHandle = await file.stat({ bigint: true });
    const afterPath = await fsp.lstat(filePath, { bigint: true });
    if (
      !context.isCurrent()
      || Boolean(context.beforeDispatch?.())
      || afterPath.isSymbolicLink()
      || !afterPath.isFile()
      || !sameFileIdentity(stat, afterHandle)
      || !sameFileIdentity(stat, afterPath)
      || afterHandle.size !== stat.size
      || afterPath.size !== stat.size
    ) {
      return { ok: false, reason: 'unreadable' };
    }
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    await file.close();
  }
}

function escapeMultipartParam(value: string): string {
  return value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
}

function multipartScalarBytes(name: string, value: string): number {
  const normalizedValue = value.replace(/\r\n|\r|\n/g, '\r\n');
  const header = `Content-Disposition: form-data; name="${escapeMultipartParam(name)}"\r\n\r\n`;
  return MULTIPART_BOUNDARY_LINE_BYTES + Buffer.byteLength(header) + Buffer.byteLength(normalizedValue) + 2;
}

function multipartFileOverheadBytes(formField: string, filename: string, contentType: string): number {
  const header = `Content-Disposition: form-data; name="${escapeMultipartParam(formField)}"; filename="${escapeMultipartParam(filename)}"\r\nContent-Type: ${contentType}\r\n\r\n`;
  return MULTIPART_BOUNDARY_LINE_BYTES + Buffer.byteLength(header) + 2;
}

async function audioForm(body: Record<string, unknown>, hash: unknown, context: PluginMediaRequestContext): Promise<FormData | undefined> {
  if (typeof hash !== 'string' || !MANAGED_MEDIA_HASH_RE.test(hash) || Object.hasOwn(body, 'file')) return undefined;
  const fields = Object.entries(body);
  if (fields.some(([, value]) => typeof value !== 'string')) return undefined;
  let remainingBytes = DEFAULT_PAYLOAD_BYTES - MULTIPART_CLOSING_BOUNDARY_BYTES;
  for (const [name, value] of fields) {
    remainingBytes -= multipartScalarBytes(name, value as string);
  }
  const minFileOverhead = multipartFileOverheadBytes('file', 'audio.', 'audio/');
  const maxFileBytes = remainingBytes - minFileOverhead;
  if (maxFileBytes <= 0) return undefined;
  const path = await context.resolveMedia(hash);
  if (!path || !context.isCurrent() || context.beforeDispatch?.()) return undefined;
  const readResult = await readBoundedFile(path, maxFileBytes, context);
  if (!readResult.ok || !context.isCurrent() || context.beforeDispatch?.()) return undefined;
  const bytes = readResult.bytes;
  const sniffed = sniffMediaMime(bytes);
  const mime = sniffed === 'video/webm' && isAudioOnlyWebm(bytes) ? 'audio/webm' : sniffed;
  const extension = mime === 'audio/mpeg' ? 'mp3' : mime === 'audio/mp4' ? 'm4a' : mime?.startsWith('audio/') ? mime.slice(6) : undefined;
  if (!mime || !extension) return undefined;
  const filename = `audio.${extension}`;
  if (multipartFileOverheadBytes('file', filename, mime) + bytes.byteLength > remainingBytes) return undefined;
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value as string);
  form.append('file', new Blob([bytes], { type: mime }), filename);
  return form;
}

async function imageEditForm(
  body: Record<string, unknown>,
  rawFiles: unknown,
  fileGuides: readonly MediaMultipartFileGuide[],
  maxRequestBytes: number,
  context: PluginMediaRequestContext,
): Promise<{ ok: true; form: FormData } | { ok: false; errorCode: string; message: string }> {
  const filesByBodyField = new Map(fileGuides.map(guide => [guide.bodyField, guide]));
  const reservedFields = new Set(fileGuides.flatMap(guide => [guide.bodyField, guide.formField]));
  const scalarFields: Array<[string, string]> = [];
  for (const [field, value] of Object.entries(body)) {
    if (reservedFields.has(field)) {
      return failure('INVALID_INPUT', 'multipart 表单字段不能与文件字段重名，请通过 files 提供图片哈希');
    }
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      scalarFields.push([field, value]);
      continue;
    }
    if (typeof value === 'boolean') {
      scalarFields.push([field, String(value)]);
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      scalarFields.push([field, String(value)]);
      continue;
    }
    return failure('INVALID_INPUT', 'multipart 普通表单字段仅支持字符串、有限数字或布尔值');
  }

  const files = record(rawFiles);
  if (!files) {
    return failure('INVALID_INPUT', 'multipart 图像编辑必须通过 files 提供受管图片哈希');
  }
  const planned: Array<{ guide: MediaMultipartFileGuide; hashes: string[] }> = [];
  let totalFiles = 0;
  for (const [field, rawValue] of Object.entries(files)) {
    if (rawValue === undefined) continue;
    const fileGuide = filesByBodyField.get(field);
    if (!fileGuide) {
      return failure('INVALID_INPUT', 'files 包含当前模型未声明的文件字段');
    }
    if (fileGuide.kind !== 'image') {
      return failure('UNAVAILABLE', '此模型的图像编辑接口包含不支持的媒体文件类型');
    }
    const hashes = Array.isArray(rawValue) ? rawValue : [rawValue];
    if (hashes.length === 0 || hashes.length > fileGuide.maxItems) {
      return failure('INVALID_INPUT', 'files 中的图片数量超出模型接口限制');
    }
    if (hashes.some(hash => typeof hash !== 'string' || !MANAGED_MEDIA_HASH_RE.test(hash))) {
      return failure('INVALID_INPUT', 'files 仅支持 64 位十六进制受管媒体哈希');
    }
    planned.push({ guide: fileGuide, hashes: hashes as string[] });
    totalFiles += hashes.length;
  }
  if (totalFiles === 0) {
    return failure('INVALID_INPUT', 'multipart 图像编辑至少需要提供一张受管图片');
  }

  let remainingBytes = maxRequestBytes - MULTIPART_CLOSING_BOUNDARY_BYTES;
  for (const [name, value] of scalarFields) {
    remainingBytes -= multipartScalarBytes(name, value);
  }
  if (remainingBytes <= 0) {
    return failure('INVALID_INPUT', '请求体超过媒体接口大小限制');
  }

  const form = new FormData();
  for (const [name, value] of scalarFields) form.append(name, value);

  const preDispatchRefusal = () => (!context.isCurrent() ? denied() : context.beforeDispatch?.() ?? null);
  for (const { guide: fileGuide, hashes } of planned) {
    for (const [index, hash] of hashes.entries()) {
      const beforeResolveRefusal = preDispatchRefusal();
      if (beforeResolveRefusal) return beforeResolveRefusal;
      const minFileOverhead = multipartFileOverheadBytes(
        fileGuide.formField,
        `${fileGuide.bodyField}-${index + 1}.png`,
        'image/png',
      );
      const maxFileBytes = remainingBytes - minFileOverhead;
      if (maxFileBytes <= 0) {
        return failure('INVALID_INPUT', '请求体超过媒体接口大小限制');
      }
      const filePath = await context.resolveMedia(hash);
      const afterResolveRefusal = preDispatchRefusal();
      if (afterResolveRefusal) return afterResolveRefusal;
      if (!filePath) {
        return failure('INVALID_INPUT', '仅支持当前插件有权使用的受管图片文件');
      }
      const readResult = await readBoundedFile(filePath, maxFileBytes, context);
      const afterReadRefusal = preDispatchRefusal();
      if (afterReadRefusal) return afterReadRefusal;
      if (!readResult.ok) {
        return readResult.reason === 'too_large'
          ? failure('INVALID_INPUT', '请求体超过媒体接口大小限制')
          : failure('INVALID_INPUT', '仅支持当前插件有权使用的有界图片文件');
      }
      const mime = sniffMediaMime(readResult.bytes);
      const extension = mime ? IMAGE_MIME_EXTENSIONS[mime] : undefined;
      if (!mime || !extension) {
        return failure('INVALID_INPUT', '仅支持 PNG、JPEG、WebP 或 GIF 图片文件');
      }
      const filename = `${fileGuide.bodyField}-${index + 1}.${extension}`;
      const partBytes = multipartFileOverheadBytes(fileGuide.formField, filename, mime) + readResult.bytes.byteLength;
      remainingBytes -= partBytes;
      if (remainingBytes < 0) {
        return failure('INVALID_INPUT', '请求体超过媒体接口大小限制');
      }
      form.append(
        fileGuide.formField,
        new Blob([readResult.bytes], { type: mime }),
        filename,
      );
    }
  }

  return { ok: true, form };
}

export function createPluginMediaRequester(deps: Dependencies) {
  const videoReferences = new Map<string, VideoReference>();

  return async (input: unknown, context: PluginMediaRequestContext) => {
    const settlementObserver = deps.getSettlementObserver?.() ?? deps.settlementObserver;
    const request = record(input);
    const model = request?.model;
    const operation = GHOST_DIRECT_MEDIA_OPERATIONS.find(value => value === request?.operation);
    if (!request || typeof model !== 'string' || !model || model.length > 256 || !operation) {
      return failure('INVALID_INPUT', '请指定有效的媒体操作和模型');
    }
    const preDispatchRefusal = () => (!context.isCurrent() ? denied() : context.beforeDispatch?.() ?? null);
    const initialRefusal = preDispatchRefusal();
    if (initialRefusal) return initialRefusal;
    if (!deps.allowsModel(model, operation)) return denied();

    let connection: ReturnType<Dependencies['getConnection']>;
    try {
      connection = deps.getConnection();
    } catch {
      return failure('CONNECTION_UNAVAILABLE', '当前账号的 Cindy AI 网关连接未就绪');
    }
    let path: string;
    let modelPath: string[] | undefined = ['model'];
    let method: 'GET' | 'POST' = 'POST';
    let headers: Record<string, string> = {};
    let timeoutMs = MAX_REQUEST_MS;
    let maxResponseBytes = DEFAULT_PAYLOAD_BYTES;
    let maxRequestBytes = DEFAULT_PAYLOAD_BYTES;
    let taskIdPath: string[] | undefined;
    let pollGuide: MediaAsyncPollGuide | undefined;
    let multipartFiles: readonly MediaMultipartFileGuide[] | undefined;
    let wireBody: BodyInit | undefined;
    let settlementTask: VideoSettlementTask | undefined;

    try {
      if (operation === 'video.poll' || operation === 'video.content') {
        const job = typeof request.jobRef === 'string' ? videoReferences.get(request.jobRef) : undefined;
        if (!job || job.expiresAt <= Date.now() || job.owner !== context.owner
          || job.instance !== context.instance || job.model !== model || job.endpoint !== connection.baseUrl) {
          return failure('JOB_UNAVAILABLE', '视频任务引用无效或已过期');
        }
        settlementTask = job.settlementTask;
        const poll = job.poll;
        if (operation === 'video.content' && !poll.contentPath) {
          return failure('UNAVAILABLE', '此模型没有独立的视频内容接口');
        }
        path = (operation === 'video.content' ? poll.contentPath! : poll.path)
          .replaceAll('{taskId}', encodeURIComponent(job.taskId));
        method = operation === 'video.content' ? 'GET' : poll.method;
        timeoutMs = Math.min(timeoutMs, poll.timeoutMs);
        if (operation === 'video.poll') {
          headers = poll.headers ?? {};
          maxResponseBytes = Math.min(maxResponseBytes, poll.maxResponseBytes);
          if (method === 'POST') {
            wireBody = JSON.stringify(poll.bodyTaskIdPath ? withField({}, poll.bodyTaskIdPath, job.taskId) : {});
          }
        }
      } else {
        if (usesInvocationGuide(operation)) {
          const { guide } = await deps.getGuide(model);
          const guideRefusal = preDispatchRefusal();
          if (guideRefusal) return guideRefusal;
          const media = guide.operations.find(item => item.capability === operation);
          if (!media) {
            return failure('UNAVAILABLE', '此模型没有可用的 Cindy AI 媒体接口');
          }
          if (operation === 'image.edit' && media.response.mode === 'async') {
            return failure('UNAVAILABLE', '此模型的图像编辑接口为异步，Cindy AI 媒体直调暂不支持');
          }
          if (media.request.bodyEncoding === 'multipart') {
            if (operation !== 'image.edit') {
              return failure('UNAVAILABLE', '此模型没有可用的 Cindy AI JSON 媒体接口');
            }
            const declaredFiles = media.request.multipartFiles;
            const guideModelPath = media.request.bodyModelPath;
            if (
              !declaredFiles?.length
              || !declaredFiles.some(item => item.kind === 'image')
              || (guideModelPath && (
                guideModelPath.length !== 1
                || declaredFiles.some(item => item.bodyField === guideModelPath[0] || item.formField === guideModelPath[0])
              ))
            ) {
              return failure('UNAVAILABLE', '此模型的图像编辑接口配置无效');
            }
            multipartFiles = declaredFiles;
          }
          path = media.request.path;
          modelPath = media.request.bodyModelPath;
          headers = media.request.headers ?? {};
          timeoutMs = Math.min(timeoutMs, media.request.timeoutMs);
          maxRequestBytes = Math.min(MAX_GUIDE_REQUEST_BYTES, media.request.maxRequestBytes);
          maxResponseBytes = Math.min(MAX_GUIDE_RESPONSE_BYTES, media.request.maxResponseBytes);
          if (operation === 'video.generate' && media.response.mode === 'async') {
            taskIdPath = media.response.taskIdPath;
            pollGuide = media.response.poll;
          }
        } else {
          const prefix = new URL(connection.baseUrl).pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
          path = `${prefix}/v1/audio/${operation === 'audio.speech' ? 'speech' : 'transcriptions'}`;
        }

        const body = record(request.body);
        if (!body || (Object.hasOwn(body, 'model') && body.model !== model)) {
          return failure('INVALID_INPUT', '请求体无效或模型字段与指定模型不一致');
        }
        const modelBody = modelPath
          ? withField(body, modelPath, model)
          : Object.fromEntries(Object.entries(body).filter(([field]) => field !== 'model'));
        if (!modelBody) return failure('INVALID_INPUT', '请求体中的模型与指定模型不一致');
        if (operation === 'image.edit' && !multipartFiles && request.files !== undefined) {
          return failure('INVALID_INPUT', '此模型的图像编辑接口使用 JSON 请求体，不支持 files 字段');
        }
        if (multipartFiles) {
          const built = await imageEditForm(modelBody, request.files, multipartFiles, maxRequestBytes, context);
          if (!built.ok) return preDispatchRefusal() ?? built;
          wireBody = built.form;
        } else if (operation === 'audio.transcribe') {
          wireBody = await audioForm(modelBody, request.audioHash, context);
          if (!wireBody) return preDispatchRefusal()
            ?? failure('INVALID_INPUT', '仅支持当前插件有权使用的有界音频文件和文本表单字段');
        } else {
          wireBody = JSON.stringify(modelBody);
          if (Buffer.byteLength(wireBody) > maxRequestBytes) {
            return failure('INVALID_INPUT', '请求体超过媒体接口大小限制');
          }
        }
      }
    } catch {
      return preDispatchRefusal() ?? failure('UNAVAILABLE', '无法准备媒体请求');
    }

    const base = new URL(connection.baseUrl);
    const url = new URL(path.replaceAll('{model}', encodeURIComponent(model)), base.origin);
    if (url.origin !== base.origin) return denied();
    let billing: GatewayMediaBillingRecorder | undefined;
    const finalBilling: { projection?: GatewayVideoBillingProjection; target?: GatewayVideoBillingTarget } = {};
    try {
      if (usesInvocationGuide(operation)) {
        const billingRefusal = preDispatchRefusal();
        if (billingRefusal) return billingRefusal;
        if (!deps.allowsModel(model, operation)) return denied();
        billing = await deps.prepareBilling({ model, sessionId: context.sessionId,
          ...(context.writeFence ? { preSend: context.writeFence } : {}),
          ...(settlementObserver && operation === 'video.generate' && pollGuide ? {
            onVideoFinal: async (projection, target) => {
              finalBilling.projection = projection;
              finalBilling.target = target;
            },
          } : {}),
        });
      }
    } catch {
      return preDispatchRefusal() ?? failure('UNAVAILABLE', '无法准备媒体计费');
    }

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const dispatchRefusal = preDispatchRefusal();
      if (dispatchRefusal) return dispatchRefusal;
      if (!deps.allowsModel(model, operation)) return denied();
      try {
        const currentConnection = deps.getConnection();
        if (currentConnection.baseUrl !== connection.baseUrl) return denied();
        connection = currentConnection;
      } catch {
        return denied();
      }
      timeout = setTimeout(() => controller.abort(), timeoutMs);
      const init: RequestInit = {
        method,
        headers: {
          ...(typeof wireBody === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
          Authorization: `Bearer ${connection.apiKey}`,
        },
        body: wireBody,
        redirect: 'error',
        signal: controller.signal,
      };
      const assertBeforeDispatch = context.beforeDispatch
        ? () => {
            const refusal = preDispatchRefusal();
            if (refusal) throw new PreDispatchRefusalError(refusal);
            if (!deps.allowsModel(model, operation)) throw new PreDispatchRefusalError(denied());
          }
        : undefined;
      const response = assertBeforeDispatch
        ? await deps.send(url.toString(), init, assertBeforeDispatch)
        : await deps.send(url.toString(), init);
      if (response.status === 401) connection.onUnauthorized();
      const recording = response.ok || (settlementObserver && operation === 'video.generate')
        ? billing?.(response) : undefined;
      if (settlementTask && settlementObserver && context.isCurrent()) {
        await settlementObserver.observe(settlementTask, readGatewayVideoBilling(response)).catch(() => undefined);
      }
      let bytes: Buffer | undefined;
      try {
        bytes = await readResponse(response, maxResponseBytes);
      } finally {
        await recording;
      }
      if (!context.isCurrent()) return denied();
      if (!bytes) return failure('RESPONSE_TOO_LARGE', '网关响应超过媒体接口大小限制');
      const contentType = (response.headers.get('content-type') ?? '')
        .replaceAll(connection.apiKey, '[redacted]');
      const binary = /^(?:audio|image|video)\//i.test(contentType)
        || /^application\/octet-stream(?:;|$)/i.test(contentType)
        || (!contentType && response.ok && (operation === 'audio.speech' || operation === 'video.content'));
      if (binary && bytes.includes(connection.apiKey)) return failure('INTERNAL', '网关响应包含敏感数据');
      const body = binary ? bytes.toString('base64') : bytes.toString('utf8').replaceAll(connection.apiKey, '[redacted]');
      const result: GhostDirectMediaResponse = {
        ok: true, status: response.status, contentType, body, encoding: binary ? 'base64' : 'utf8',
      };
      if (response.ok && taskIdPath && pollGuide) {
        let taskId: unknown;
        try { taskId = readField(JSON.parse(body), taskIdPath); } catch { }
        if (typeof taskId === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/.test(taskId)) {
          const now = Date.now();
          for (const [ref, entry] of videoReferences) {
            if (entry.expiresAt <= now) videoReferences.delete(ref);
          }
          if (videoReferences.size >= MAX_VIDEO_REFERENCES) {
            const oldest = videoReferences.keys().next().value;
            if (oldest) videoReferences.delete(oldest);
          }
          if (settlementObserver && finalBilling.projection && finalBilling.target) {
            const task = videoSettlementTask({ owner: finalBilling.target.dbOwnerId, baseUrl: connection.baseUrl,
              path: pollGuide.path, method: pollGuide.method, taskId, model });
            const binding = task && videoSettlementBinding(task, finalBilling.target);
            if (binding && context.isCurrent()) {
              const registered = await settlementObserver.register(binding, finalBilling.projection).catch(() => false);
              if (!context.isCurrent()) return denied();
              if (registered) settlementTask = task ?? undefined;
            }
          }
          result.jobRef = randomUUID();
          videoReferences.set(result.jobRef, {
            owner: context.owner, instance: context.instance, model, endpoint: connection.baseUrl,
            taskId, poll: pollGuide, expiresAt: now + GHOST_CINDY_JOB_TTL_MS,
            ...(settlementTask ? { settlementTask } : {}),
          });
        }
      }
      return result;
    } catch (error) {
      if (error instanceof PreDispatchRefusalError) return error.refusal;
      return context.isCurrent() ? failure('OUTCOME_UNKNOWN', '未收到网关响应，无法确认请求是否已执行') : denied();
    } finally {
      clearTimeout(timeout);
      billing?.finish();
    }
  };
}
