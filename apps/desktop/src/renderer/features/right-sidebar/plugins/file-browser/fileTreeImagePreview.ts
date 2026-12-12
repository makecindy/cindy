import { toLocalFileUrl } from '@/lib/localPathResolver';
import { resolveSessionFileOrigin, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { rewriteToRemoteMediaOrigin } from '../../../../../shared/remoteMediaUrl';
import { joinPath } from '@/features/cc-agent/workdir-browse/lib/fileMeta';

interface FileTreeImagePreviewUrlOptions {
  workdir: string;
  relPath: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
}

export function buildFileTreeImagePreviewUrl({
  workdir,
  relPath,
  remoteHostId,
  deviceId,
}: FileTreeImagePreviewUrlOptions): string | null {
  const localUrl = toLocalFileUrl(joinPath(workdir, relPath));
  const remoteOrigin = toRemoteMediaOrigin(
    resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId),
    workdir,
  );
  const rewritten = rewriteToRemoteMediaOrigin(localUrl, remoteOrigin);
  return remoteOrigin && rewritten === localUrl ? null : rewritten;
}
