import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isAudioOnlyWebm } from '@cindy/maker-shared/webm-audio';
import { authorizedSessionPathStillBound, type SessionPathAuthorization } from '@cindy/mcps';
import { classifyLocalAttachmentPath } from '../cindy-brain/ghostLocalPathGrant.js';
import type { createMediaIngest } from './ingestCore.js';
import { hasRef, type LedgerDb } from './ledger.js';
import { sniffMediaMime } from './sniffMediaMime.js';
import type { MediaRefCompensationScope } from './refCompensationJournal.js';

const MAX_IMPORT_BYTES = 48 * 1024 * 1024;
const referenceLocks = new Map<string, Promise<void>>();

async function withReferenceLock<T>(key: string, perform: () => Promise<T>): Promise<T> {
  const previous = referenceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  referenceLocks.set(key, next);
  try {
    await previous;
    return await perform();
  } finally {
    release();
    if (referenceLocks.get(key) === next) referenceLocks.delete(key);
  }
}

interface LocalMediaPublisherPorts {
  mimeForExt(ext: string): string | null;
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  captureScope(): {
    ownerId: string | null;
    generation: number;
    db: LedgerDb;
    compensation: MediaRefCompensationScope;
    isCurrent(): boolean;
  };
}

export function createLocalMediaPublisher(ports: LocalMediaPublisherPorts) {
  return async function publishImage(
    sourcePath: string,
    context: { sessionId: string; workingDir: string; remoteHostId?: string },
    deps: {
      isCurrent: () => boolean;
      authorize: (absPath: string) => Promise<SessionPathAuthorization>;
    },
    action: 'import_image' | 'import_media' = 'import_image',
  ): Promise<Record<string, unknown>> {
    if (context.remoteHostId) return { ok: false, errorCode: 'REMOTE_SOURCE_REQUIRED', message: 'SSH 媒体请先通过已授权的远端文件工具取回，不能读取控制端同名路径。' };
    if (!deps.isCurrent()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前任务实例已失效。' };
    const scope = ports.captureScope();
    const { db, compensation } = scope;
    const source = classifyLocalAttachmentPath(path.resolve(context.workingDir, sourcePath), context.workingDir, {
      mimeForExt: (ext) => ports.mimeForExt(ext),
    });
    if (source.kind === 'not-local') return { ok: false, errorCode: 'MEDIA_SOURCE_MISSING', message: '媒体源文件不存在或不是普通文件。请提供实际生成的文件。' };
    const imageOnly = action === 'import_image';
    if (source.kind === 'unsupported-type' || !(imageOnly ? source.mimeType.startsWith('image/') : /^(audio|video)\//.test(source.mimeType))) {
      return { ok: false, errorCode: 'INVALID_INPUT', message: imageOnly ? '只支持图片文件。' : '只支持音频或视频文件。' };
    }
    if (source.size > MAX_IMPORT_BYTES) return { ok: false, errorCode: 'MEDIA_TOO_LARGE', message: imageOnly ? '图片超过 48 MB，请先缩小图片。' : '音视频超过 48 MiB，请在预览中直接使用任务内文件路径。' };
    const grant = source.kind === 'outside-workdir' ? await deps.authorize(source.absPath) : { allowed: true as const };
    if (!grant.allowed) return { ok: false, errorCode: 'PERMISSION_DENIED', message: grant.reason };
    const isCurrent = () => deps.isCurrent() && grant.isCurrent?.() !== false && scope.isCurrent();
    if (!isCurrent() || !await authorizedSessionPathStillBound(context.workingDir, source.absPath)) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '媒体路径或任务权限已变化，请重试。' };
    }
    let buffer: Buffer;
    try {
      const file = await fs.open(source.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.size > MAX_IMPORT_BYTES) return { ok: false, errorCode: 'MEDIA_TOO_LARGE', message: '媒体文件类型或大小已变化，请重新选择。' };
        const bytes = Buffer.alloc(Number(stat.size) + 1);
        let length = 0;
        while (length < bytes.length) {
          const read = await file.read(bytes, length, bytes.length - length, length);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        const bound = await fs.stat(source.absPath, { bigint: true });
        if (BigInt(length) !== stat.size || bound.dev !== stat.dev || bound.ino !== stat.ino) {
          return { ok: false, errorCode: 'MEDIA_SOURCE_CHANGED', message: '读取期间媒体文件发生变化，请重试。' };
        }
        buffer = bytes.subarray(0, length);
      } finally {
        await file.close();
      }
    } catch (error) {
      return { ok: false, errorCode: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'MEDIA_SOURCE_MISSING' : 'MEDIA_READ_FAILED', message: '无法读取媒体源文件，请检查文件是否仍存在且可读。' };
    }
    if (!isCurrent() || !await authorizedSessionPathStillBound(context.workingDir, source.absPath)) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '媒体路径或任务权限已变化，请重试。' };
    }
    const sniffed = sniffMediaMime(buffer, source.mimeType);
    if (imageOnly && !sniffed?.startsWith('image/')) return { ok: false, errorCode: 'INVALID_IMAGE', message: '文件内容不是受支持的图片。' };
    if (!sniffed || (!imageOnly && sniffed !== source.mimeType)) {
      return { ok: false, errorCode: 'INVALID_INPUT', message: '无法识别音视频内容，或文件格式与扩展名不符。' };
    }
    const mimeType = sniffed === 'video/webm' && isAudioOnlyWebm(buffer) ? 'audio/webm' : sniffed;
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Media import scope changed'); };
    try {
      const hash = createHash('sha256').update(buffer).digest('hex');
      const reference = { refKind: 'session-attachment' as const, refId: context.sessionId };
      const key = JSON.stringify([scope.ownerId, scope.generation, context.sessionId, hash]);
      const media = await withReferenceLock(key, async () => {
        assertCurrent();
        const exists = await hasRef({ hash, ...reference }, db);
        assertCurrent();
        return ports.ingestMedia({ buffer, mimeType, isCache: false,
          refs: exists ? [] : [{ ...reference, originSessionId: context.sessionId, originKind: 'tool' }],
          assertStillValid: assertCurrent, refCompensationScope: compensation,
        }, db);
      });
      assertCurrent();
      const kind = mimeType.split('/')[0];
      return { ok: true, [`xdt_${kind}_urls`]: [media.url], url: media.url, filename: `${media.hash}${media.ext}`,
        message: '已导入当前 Host 并登记任务引用。请在回复中使用返回的受管地址嵌入媒体。此结果不代表远端设备已完成下载。' };
    } catch {
      return { ok: false, errorCode: 'MEDIA_PUBLISH_FAILED', message: '媒体未完成入库或任务归属登记，请检查当前任务后重试。' };
    }
  };
}
