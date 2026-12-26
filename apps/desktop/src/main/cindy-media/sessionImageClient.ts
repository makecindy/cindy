import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';
import { resolveRealpathWithPercentFallback } from '../percentEncodedPathCore.js';
import { CACHEABLE_IMAGE_EXTS, classifyLightboxMediaUrl, mimeTypeForExt, prepareSessionImageBytes,
  REMOTE_IMAGE_MAX_BYTES, type LightboxMediaDeps } from '../lightboxMediaActions.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSessionImageTransfer } from './sessionImageTransferCore.js';

interface ClientPorts extends Pick<LightboxMediaDeps, 'fetchRemoteImage' | 'fetchRemoteMediaImage' | 'now'> {
  profileDir: string;
  check(): void;
  resolveLegacy(url: string): string;
  invoke(input: unknown): Promise<unknown>;
}

export function captureSessionImageOwner(readOwner: () => HostIpcOwnerStamp | null, signal: AbortSignal) {
  const owner = readOwner();
  return () => {
    signal.throwIfAborted();
    const current = readOwner();
    if (!owner?.dataOwnerId || !current || !matchesHostIpcOwnerStamp(owner, current)) {
      throwIpcError('OWNER_CHANGED', 'Media owner changed');
    }
  };
}

export async function forwardSessionImage(args: readonly unknown[], deps: ClientPorts) {
  deps.check();
  const input = args[0] as { url?: unknown; sessionId?: unknown } | null;
  if (args.length !== 1 || typeof input?.url !== 'string' || typeof input.sessionId !== 'string' || !input.sessionId.trim()) {
    throwIpcError('INVALID_PARAMS', 'Image URL and session required');
  }
  const { sessionId, url } = input;
  if (url.startsWith('cindy-media://')) return deps.invoke({ sessionId, url });
  const source = classifyLightboxMediaUrl(url);
  if (source.kind === 'unsupported') throwIpcError('INVALID_PARAMS', 'Unsupported image source');
  let image: { buffer: Buffer; mimeType: string; name: string; ext: string };
  if (source.kind === 'image-cache' || source.kind === 'local-file') {
    const rawFile = source.kind === 'image-cache' ? deps.resolveLegacy(url) : source.absPath;
    const profile = await fs.realpath(deps.profileDir);
    const blocked = [...getSensitiveMediaBlocklist(), ...(source.kind === 'local-file' ? [profile] : [])];
    const resolved = await resolveRealpathWithPercentFallback(rawFile, {
      allowFallback: source.kind === 'local-file',
      isAllowed: (candidate) => isPathAllowedAgainst(candidate, blocked),
      realpathFn: fs.realpath,
    });
    if (!resolved.ok) {
      if (resolved.reason === 'denied') throwIpcError('PERMISSION_DENIED', 'Image path unavailable');
      throw resolved.error;
    }
    const file = resolved.absPath;
    const real = resolved.realPath;
    const ext = path.extname(file).toLowerCase();
    const legacyChanged = source.kind === 'image-cache' && real !== path.join(profile, path.relative(deps.profileDir, file));
    if (!isPathAllowedAgainst(real, blocked)
      || !CACHEABLE_IMAGE_EXTS.has(ext) || legacyChanged) {
      throwIpcError('PERMISSION_DENIED', 'Image path unavailable');
    }
    const bytes = await readBoundedFileNoFollow(real, REMOTE_IMAGE_MAX_BYTES, {
      containWithin: path.dirname(real), nonBlocking: true, verifyContentStability: true,
    });
    if (!bytes) throwIpcError('INVALID_PARAMS', 'Image unavailable or too large');
    image = { buffer: bytes, mimeType: mimeTypeForExt(ext), ext, name: path.basename(file) };
  } else {
    image = await prepareSessionImageBytes(source, deps);
  }
  deps.check();
  return withSessionImageTransfer(deps.profileDir, image, sessionId, transfer => {
    deps.check();
    return deps.invoke(transfer);
  });
}
