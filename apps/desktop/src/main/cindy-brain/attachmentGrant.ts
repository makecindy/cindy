export interface ResolvedGrantSource {
  absPath: string;
  mimeType: string;
  originKind?: 'user' | 'tool';
  buffer?: Uint8Array;
}

export interface AttachmentGrantDeps {
  isCurrent?: () => boolean;
  resolveImageUrl(url: string): ResolvedGrantSource | Promise<ResolvedGrantSource>;
  readFile(absPath: string): Promise<Uint8Array>;
  writeBlob(params: { buffer: Uint8Array; mimeType: string }): Promise<{
    hash: string;
    ext: string;
    mimeType: string;
    bytes: number;
  }>;
  recordBlob(params: { hash: string; ext: string; mimeType: string; bytes: number; isCache: boolean }): Promise<void>;
  addRef(params: {
    hash: string;
    refKind: 'ghost-grant' | 'ghost-tool-grant';
    refId: string;
    originKind: 'user' | 'tool';
    label?: string;
  }): Promise<string>;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export const MAX_GRANT_ATTACHMENTS = 4;

export const MAX_GRANT_ONLY_ATTACHMENTS = 32;

export class GrantPolicyError extends Error {}

export const GRANT_AUTHORIZATION_CHANGED_MESSAGE =
  'Task or Plan permissions changed; retry with the current scope.';

export type AttachmentGrantResult =
  | { ok: true; hashes: string[] }
  | { ok: false; message: string };

export async function grantAttachmentsToGhost(
  deps: AttachmentGrantDeps,
  params: { ghostId: string; urls: string[]; maxCount?: number },
): Promise<AttachmentGrantResult> {
  const { ghostId, urls } = params;
  const expired = () => deps.isCurrent?.() === false;
  const denied = { ok: false as const, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  const maxCount = params.maxCount ?? MAX_GRANT_ATTACHMENTS;
  if (urls.length === 0) return { ok: true, hashes: [] };
  if (urls.length > maxCount) {
    return { ok: false, message: `附件过多(单次上限 ${maxCount} 项)` };
  }
  const resolved: ResolvedGrantSource[] = [];
  for (const url of urls) {
    if (expired()) return denied;
    try {
      resolved.push(await deps.resolveImageUrl(url));
    } catch (err) {
      deps.log?.warn('ghost attachment grant: resolve failed', {
        ghostId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (err instanceof GrantPolicyError) {
        return { ok: false, message: err.message };
      }
      return {
        ok: false,
        message: `附件地址无法解析:${url}(接受 xdt-image://<会话ID>/<文件名>、cindy-media://blobs/<指纹>.<后缀>,或该媒体在本机图片缓存 / 媒体总仓内的绝对路径)`,
      };
    }
  }
  const hashes: string[] = [];
  for (const r of resolved) {
    try {
      if (expired()) return denied;
      const buffer = r.buffer ?? (await deps.readFile(r.absPath));
      if (expired()) return denied;
      const written = await deps.writeBlob({ buffer, mimeType: r.mimeType });
      if (expired()) return denied;
      await deps.recordBlob({
        hash: written.hash,
        ext: written.ext,
        mimeType: written.mimeType,
        bytes: written.bytes,
        isCache: false,
      });
      const originKind = r.originKind ?? 'user';
      if (expired()) return denied;
      await deps.addRef({
        hash: written.hash,
        refKind: originKind === 'user' ? 'ghost-grant' : 'ghost-tool-grant',
        refId: ghostId,
        originKind,
      });
      hashes.push(written.hash);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.log?.warn('ghost attachment grant: import failed', { ghostId, error: message });
      return { ok: false, message: `附件过户失败:${message}` };
    }
  }
  if (expired()) return denied;
  deps.log?.info('ghost attachment grant: done', { ghostId, count: hashes.length });
  return { ok: true, hashes };
}
