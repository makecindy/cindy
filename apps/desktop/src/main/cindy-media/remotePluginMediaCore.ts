import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isSharedTaskMediaKey } from '@cindy/device-link';
import { GHOST_CINDY_DEPOSIT_MAX_BYTES } from '../../shared/ghost.js';
import { isAgentNetMediaReference } from '../device-link/agentNetMediaRouting.js';
import type { createMediaTransfer } from '../device-link/mediaTransfer.js';
import { mimeForExt, type createBlobStore } from './blobStore.js';
import type { PublishImagePorts } from './publishImageCore.js';
import { sniffMediaMime } from './sniffMediaMime.js';
import { getDbClient } from '../localDb/client/current.js';
import { hasRef, withSessionMediaRefLock } from './ledger.js';

export const PLUGIN_MEDIA_PREFIX = 'cindy-plugin-media://';
const BLOB = /^cindy-media:\/\/blobs\/([a-f0-9]{64})(\.[a-z0-9]{2,5})$/;
const TTL = 30 * 60_000;
const MAX_HANDLES = 512;
const REMOTE_HINT = '原件在来源电脑。按需用 media.resolve_local_path 原样传入 cindy-plugin-media:// 地址，授权后取回本机。';
const LOCAL_STAGES = new Set(['local-lookup', 'staging', 'verify', 'store', 'open', 'cleanup']);
const REMOTE_STAGES = new Set(['source', 'metadata', 'fetch', 'download']);
const LOCAL_ERRNO = /^(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO|EMFILE|ENFILE|ENOENT|EEXIST|ENOTDIR)$/;
type Receipt = { scope: string; device: string; original: string; expires: number };

export function createPluginMediaReceipts(now = Date.now) {
  const handles = new Map<string, Receipt>();
  function issue(result: unknown, scope: string, device: string) {
    const seen = new Map<string, string>();
    const omitted = new Set<string>();
    function visit(value: unknown, depth: number): unknown {
      if (typeof value === 'string' && mimeForExt(BLOB.exec(value)?.[2] ?? '')) {
        const existing = seen.get(value);
        if (existing) return existing;
        if (seen.size >= MAX_HANDLES) {
          omitted.add(value);
          return value;
        }
        const url = PLUGIN_MEDIA_PREFIX + randomUUID();
        handles.set(url, { scope, device, original: value, expires: now() + TTL });
        if (handles.size > MAX_HANDLES) handles.delete(handles.keys().next().value!);
        seen.set(value, url);
        return url;
      }
      if (!value || typeof value !== 'object' || depth >= 16) return value;
      if (Array.isArray(value)) return value.map(item => visit(item, depth + 1));
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, depth + 1)]));
    }
    const mapped = visit(result, 0);
    return {
      result: mapped,
      ...(seen.size ? { remoteMedia: { sourceDeviceId: device, status: 'remote',
        hint: omitted.size ? REMOTE_HINT + '单次结果最多生成 ' + MAX_HANDLES + ' 个引用，另有 ' + omitted.size +
          ' 个原件未生成引用，请缩小范围分批查询。' : REMOTE_HINT } } : {}),
    };
  }
  return {
    issue,
    lookup(url: string, scope: string) {
      const receipt = handles.get(url);
      return receipt && receipt.scope === scope && receipt.expires > now() ? receipt : undefined;
    },
  };
}

type Transfer = {
  downloadToFile: ReturnType<typeof createMediaTransfer>['downloadToFile'];
  isCurrent(): boolean;
};
export type PluginMediaPorts = Pick<PublishImagePorts, 'ingestMedia' | 'captureMediaRefCompensationScope'> & {
  captureTransfer(): Transfer | null;
  captureWriter?(): () => void;
};
export type PluginMediaSource = {
  assertCurrent(): void;
  fetch(metadataOnly: boolean, check: () => void, signal?: AbortSignal): Promise<unknown>;
};
type Confirmation = { ok: true; isCurrent?: () => boolean } | { ok: false; errorCode: string; message: string };
type MediaResult = Record<string, unknown>;
const failure = (errorCode: string, message: string) => ({ ok: false, errorCode, message });

const DIAGNOSTIC_CODES = new Set(`
  ENOSPC EDQUOT EACCES EPERM EROFS EIO EMFILE ENFILE ENOENT EEXIST ENOTDIR
  ECONNRESET ECONNREFUSED ECONNABORTED ETIMEDOUT ENOTFOUND EPIPE EAI_AGAIN ENETUNREACH EHOSTUNREACH
  UND_ERR_CONNECT_TIMEOUT UND_ERR_SOCKET UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT
  SQLITE_BUSY SQLITE_FULL SQLITE_IOERR SQLITE_READONLY SQLITE_CORRUPT
  DEVICE_OFFLINE REMOTE_DISABLED VERSION_MISMATCH PAYLOAD_TOO_LARGE RATE_LIMITED BAD_REQUEST INTERNAL
  CHANNEL_NOT_ALLOWED NOT_FOUND ACCESS_REVOKED INVOKE_TIMEOUT PEER_RESET LINK_NOT_OPEN NOT_CONNECTED
  BACKPRESSURE MEDIA_FETCH_FAILED OSS_DOWNLOAD_FAILED OSS_DOWNLOAD_EMPTY
  MEDIA_FILE_NOT_FOUND MEDIA_REFERENCE_INVALID PERMISSION_DENIED CONNECTION_CHANGED
`.trim().split(/\s+/));

function diagnosticCode(error: unknown) {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && DIAGNOSTIC_CODES.has(code)) return code;
    current = cause;
  }
  return 'UNKNOWN';
}

function untilAborted<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function receivePluginMedia(input: {
  receipt: Receipt;
  sessionId: string;
  ownerId: string;
  signal?: AbortSignal;
  progress?(bytes: number, total: number): void;
  store: Pick<ReturnType<typeof createBlobStore>, 'resolveSafe' | 'mimeForExt'>;
  ports: PluginMediaPorts;
  source(): PluginMediaSource;
  assertCurrent(): void;
  confirm(path: string, mime: string, bytes?: number): Promise<Confirmation>;
  resolve(url: string): Promise<MediaResult>;
  warn(message: string, fields: { stage: string; category: string; code: string }): void;
}) {
  const { receipt, ports, sessionId, signal } = input;
  const match = BLOB.exec(receipt.original);
  const mime = match && input.store.mimeForExt(match[2]!);
  if (!match || !mime) return failure('MEDIA_REFERENCE_INVALID', '不支持此远端媒体类型。');
  const hash = match[1]!;
  let approved: (() => boolean) | undefined;
  let stage = 'local-lookup';
  let contextChanged = false;
  const report = (category: string, code: string) =>
    input.warn('remote plugin media retrieval failed', { stage, category, code });
  try {
    const writer = ports.captureWriter?.();
    const watchContext = (run: () => void) => {
      try {
        run();
      } catch (error) {
        contextChanged = true;
        throw error;
      }
    };
    const check = () => watchContext(() => {
      signal?.throwIfAborted();
      input.assertCurrent();
      writer?.();
      if (approved?.() === false) throw new Error('STALE_APPROVAL');
    });
    check();
    const local = await input.resolve(receipt.original);
    check();
    const target = input.store.resolveSafe(receipt.original);
    if (local.ok === true) {
      stage = 'approval';
      const confirmation = await untilAborted(signal, input.confirm(target.absPath, mime));
      if (!confirmation.ok) return confirmation;
      approved = confirmation.isCurrent;
      check();
      stage = 'open';
      const current = await input.resolve(receipt.original);
      check();
      return current.ok === true ? { ...current, sourceDeviceId: receipt.device, transfer: 'local' } : current;
    }
    if (local.errorCode !== 'MEDIA_FILE_NOT_FOUND') return local;
    stage = 'source';
    const transfer = ports.captureTransfer();
    if (!transfer) return failure('REMOTE_MEDIA_UNAVAILABLE', '设备互联未就绪，请连接来源电脑后重试。');
    const source = input.source();
    const guard = () => {
      check();
      watchContext(() => {
        source.assertCurrent();
        if (!transfer.isCurrent()) throw new Error('TRANSFER_RETIRED');
      });
    };
    guard();
    stage = 'metadata';
    const metadata = await untilAborted(signal, source.fetch(true, guard, signal)) as { size?: number; mimeType?: string };
    guard();
    const size = metadata?.size;
    if (!size || !Number.isSafeInteger(size) || size < 1 || size > GHOST_CINDY_DEPOSIT_MAX_BYTES || metadata.mimeType !== mime) {
      return failure('REMOTE_MEDIA_INVALID', '远端文件类型或长度无效，或超过单份 50 MiB 的限制。');
    }
    stage = 'approval';
    const confirmation = await untilAborted(signal, input.confirm(target.absPath, mime, size));
    if (!confirmation.ok) return confirmation;
    approved = confirmation.isCurrent;
    guard();
    stage = 'fetch';
    const fetched = await untilAborted(signal, source.fetch(false, guard, signal)) as
      { ossKey?: string; size?: number; mimeType?: string };
    guard();
    const key = fetched?.ossKey;
    if (fetched?.size !== size || fetched.mimeType !== mime || !key || typeof key !== 'string' ||
        isSharedTaskMediaKey(key) || (!isAgentNetMediaReference(key) &&
          (key.split('/').length !== 4 || !key.startsWith('cindy/device-link/' + input.ownerId + '/') ||
           !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(key.split('/')[3]!)))) {
      return failure('REMOTE_MEDIA_INVALID', '来源电脑返回的媒体与请求不符，请重新导出。');
    }
    stage = 'staging';
    const directory = await mkdtemp(path.join(tmpdir(), 'cindy-plugin-media-'));
    try {
      const file = path.join(directory, 'original');
      guard();
      stage = 'download';
      await transfer.downloadToFile(key, file, { size, sha256: hash }, bytes => {
        guard();
        input.progress?.(bytes, size);
      }, signal,
        { root: directory, assertCurrent: guard, assertDeliveryCurrent: guard, signal });
      guard();
      stage = 'verify';
      const buffer = await readFile(file, { signal });
      guard();
      if (buffer.length !== size || createHash('sha256').update(buffer).digest('hex') !== hash ||
          sniffMediaMime(buffer, mime) !== mime || (mime === 'model/gltf-binary' && buffer.readUInt32LE(8) !== size)) {
        return failure('REMOTE_MEDIA_INTEGRITY', '原件校验失败，请从来源电脑重新取回。');
      }
      stage = 'store';
      const db = getDbClient().drizzle;
      const reference = { refKind: 'session-attachment' as const, refId: sessionId };
      await withSessionMediaRefLock(db, sessionId, async () => {
        guard();
        const exists = await hasRef({ hash, ...reference }, db);
        guard();
        await ports.ingestMedia({ buffer, mimeType: mime, isCache: false,
          refs: exists ? [] : [{ ...reference, originSessionId: sessionId, originKind: 'tool' }],
          assertStillValid: guard, refCompensationScope: ports.captureMediaRefCompensationScope(),
        }, db);
      });
    } finally {
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        stage = 'cleanup';
        throw error;
      });
    }
    guard();
    stage = 'open';
    const resolved = await input.resolve(receipt.original);
    guard();
    if (resolved.ok !== true || resolved.local_path !== target.absPath) {
      report('local-storage', diagnosticCode({ code: resolved.errorCode }));
      return failure('REMOTE_MEDIA_UNAVAILABLE', '原件未能在当前任务中打开，请重试。');
    }
    return { ...resolved, sourceDeviceId: receipt.device, transfer: 'received', bytes: size, sha256: hash };
  } catch (error) {
    if (signal?.aborted) return failure('REMOTE_MEDIA_CANCELLED', '已取消取回远端原件。');
    const code = diagnosticCode(error);
    const category = contextChanged ? 'context-changed'
      : LOCAL_STAGES.has(stage) || LOCAL_ERRNO.test(code) ? 'local-storage'
        : REMOTE_STAGES.has(stage) ? 'remote' : 'internal';
    report(category, code);
    if (error instanceof Error && error.name === 'AttachmentIntegrityError') {
      return failure('REMOTE_MEDIA_INTEGRITY', '原件校验失败，请从来源电脑重新取回。');
    }
    if (error instanceof Error && error.message.includes('MEDIA_SOURCE_MISSING')) {
      return failure('REMOTE_MEDIA_MISSING', '来源电脑上已找不到原件，请重新导出。');
    }
    if (category === 'local-storage') {
      return failure('REMOTE_MEDIA_STORAGE_FAILED', '原件无法在本机保存或读取，请检查本机磁盘空间和权限后重试，无需重新生成。');
    }
    return failure('REMOTE_MEDIA_UNAVAILABLE', '取回失败，请检查来源电脑连接和当前任务权限后重试，无需重新生成。');
  }
}
