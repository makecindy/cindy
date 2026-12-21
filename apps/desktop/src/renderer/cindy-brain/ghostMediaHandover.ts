import type { TFunction } from 'i18next';
import { GHOST_MEDIA_HANDOVER_MIME, type GhostMediaHandover } from '../../shared/ghost';

import { getMimeType, type AttachedFile } from '@/lib/fileTypes';
import { getDraft, saveDraft } from '@/lib/composerDraftStore';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

const GHOST_MEDIA_URI_RE = /^cindy-ghost:\/\/[a-z0-9-]{1,32}\/(media|preview)\/\S+$/;

export function getGhostMediaUriFromDataTransfer(dt: DataTransfer): string | null {
  for (const type of ['text/uri-list', 'text/plain']) {
    const raw = dt.getData(type);
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate || candidate.startsWith('#')) continue;
      if (GHOST_MEDIA_URI_RE.test(candidate)) return candidate;
      break;
    }
  }
  return null;
}

export function getGhostMediaHandoverFromDataTransfer(dt: DataTransfer): GhostMediaHandover | null {
  const uri = getGhostMediaUriFromDataTransfer(dt);
  const raw = dt.getData(GHOST_MEDIA_HANDOVER_MIME);
  if (!raw && !Array.from(dt.types).includes(GHOST_MEDIA_HANDOVER_MIME)) return uri ? { uri, sourceToken: '' } : null;
  try {
    const payload = raw.length <= 4096 ? JSON.parse(raw) as unknown : null;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const source = payload as Record<string, unknown>;
      if (typeof source.uri === 'string' && GHOST_MEDIA_URI_RE.test(source.uri)
        && typeof source.sourceToken === 'string' && source.sourceToken.length > 0
        && source.sourceToken.length <= 128) {
        return { uri: source.uri, sourceToken: source.sourceToken };
      }
    }
  } catch {
    return { uri: uri ?? '', sourceToken: '' };
  }
  return { uri: uri ?? '', sourceToken: '' };
}

export async function attachGhostMediaToSession(
  source: string | GhostMediaHandover,
  sessionId: string,
  t: TFunction,
  options?: { isCurrent?: () => boolean; onBeforeCommit?: () => void },
): Promise<void> {
  const isCurrent = () => options?.isCurrent?.() ?? true;
  if (!isCurrent()) return;
  try {
    const { uri, sourceToken } = typeof source === 'string' ? { uri: source } : source;
    const resolved = sourceToken === undefined
      ? await window.electronAPI.ghosts.resolvePanelMedia(uri)
      : await window.electronAPI.ghosts.resolvePanelMedia(uri, 'attach', undefined, sourceToken);
    if (!isCurrent()) return;
    if (resolved.kind === 'video') {
      appendDraftAttachment(sessionId, {
        id: crypto.randomUUID(),
        name: resolved.name,
        path: resolved.absPath,
        ext: resolved.ext,
        size: resolved.size,
        category: 'file',
        mimeType: resolved.mimeType || getMimeType(resolved.ext, 'file'),
      });
      options?.onBeforeCommit?.();
      toast.success(t('chat.media.sentToChat'));
      return;
    }
    const meta = await window.electronAPI.cacheMediaForSession({ url: resolved.url, sessionId });
    if (!isCurrent()) {
      if (meta.url?.startsWith('xdt-image://')) {
        void window.electronAPI.cleanupCachedImages?.([meta.url])?.catch(() => undefined);
      }
      return;
    }
    appendDraftAttachment(sessionId, {
      id: crypto.randomUUID(),
      name: meta.name,
      path: `clipboard://ghost-drop-${Date.now()}`,
      ext: meta.ext,
      size: meta.size,
      category: 'image',
      mimeType: meta.mimeType || getMimeType(meta.ext, 'image'),
      url: meta.url,
      originalName: meta.name,
    });
    options?.onBeforeCommit?.();
    toast.success(t('chat.media.sentToChat'));
  } catch (err) {
    if (!isCurrent()) return;
    toast.error(extractIpcError(err)?.message ?? t('chat.media.sendToChatFailed'));
  }
}

function appendDraftAttachment(sessionId: string, attached: AttachedFile): void {
  const existing = getDraft(sessionId);
  saveDraft(
    sessionId,
    {
      text: existing?.text ?? null,
      attachments: [...(existing?.attachments ?? []), attached],
      quotes: existing?.quotes ?? [],
      browserComments: existing?.browserComments ?? [],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}
