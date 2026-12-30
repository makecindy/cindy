import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import {
  composerDraftEditedAt,
  isComposerDraftResidentSync,
  readComposerDocumentDraftSync,
  readComposerDraftSync,
  saveComposerDocumentDraft,
  saveComposerDraft,
} from '@/session/composerDraftStore';
import {
  appendComposerNode,
  composerDocumentProjectedText,
  mentionComposerNode,
  textComposerDocument,
} from '@/session/composerDocument';
import { serializeAtResource } from '@/session/composerPalette';
import { imageMimeFromUrl } from '@/session/remoteMediaDiskCache';
import {
  forgetObservedSyncedComposerDraft,
  isSyncedComposerDraftObserved,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordPendingLocalDraftText,
} from '@/session/syncedComposerDraftStore';

const SHARE_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  json: 'application/json',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
};

export function shareMimeForFileName(name: string): string {
  const fromImage = imageMimeFromUrl(name);
  if (fromImage) return fromImage;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return (ext && SHARE_MIME_BY_EXT[ext]) || 'application/octet-stream';
}

function containsPathToken(text: string, token: string): boolean {
  for (let start = text.indexOf(token); start >= 0; start = text.indexOf(token, start + 1)) {
    const end = start + token.length;
    if ((start === 0 || /\s/.test(text[start - 1])) && (end === text.length || /\s/.test(text[end]))) {
      return true;
    }
  }
  return false;
}

export function mergePathIntoComposerDraft(
  sessionId: string,
  relPath: string,
  kind: 'file' | 'dir' = 'file',
  deviceId?: string,
): string {
  const resident = isComposerDraftResidentSync(sessionId);
  const canUpdateSyncedDraft = resident && (!deviceId || isSyncedComposerDraftObserved(deviceId, sessionId));
  const existing = readComposerDraftSync(sessionId) ?? '';
  const token = serializeAtResource({ type: kind, relPath });
  const currentDocument = readComposerDocumentDraftSync(sessionId) ?? textComposerDocument(existing);
  const cachedSynced = deviceId ? readSyncedComposerDraftSync(deviceId, sessionId) : undefined;
  const matchesResidentDirtyDraft = Boolean(
    resident
    && cachedSynced
    && (cachedSynced.dirtyText || cachedSynced.pendingClear)
    && (
      existing === cachedSynced.text
      || (
        composerDraftEditedAt(currentDocument) !== undefined
        && (cachedSynced.text.length > 0 ? existing.startsWith(cachedSynced.text) : Boolean(cachedSynced.pendingClear))
      )
    ),
  );
  const shouldStampEditedAt = canUpdateSyncedDraft || matchesResidentDirtyDraft;
  if (currentDocument.nodes.some(node =>
    (node.type === 'mention' && node.kind === kind && node.raw === token)
    || (node.type === 'text' && containsPathToken(node.text, token))
  )) return existing;
  const separated = existing.length > 0 && !existing.endsWith(' ') && !existing.endsWith('\n')
    ? appendComposerNode(currentDocument, { type: 'text', text: ' ' })
    : currentDocument;
  const withMention = appendComposerNode(
    separated,
    mentionComposerNode({ type: kind, relPath }),
  );
  const mergedDocument = appendComposerNode(withMention, { type: 'text', text: ' ' });
  const merged = composerDocumentProjectedText(mergedDocument);
  saveComposerDocumentDraft(sessionId, mergedDocument, shouldStampEditedAt ? undefined : { preserveEditedAt: true });
  saveComposerDraft(sessionId, merged);
  if (deviceId) {
    if (canUpdateSyncedDraft) recordPendingLocalDraftText(deviceId, sessionId, merged);
    else forgetObservedSyncedComposerDraft(deviceId, sessionId);
  }
  return merged;
}

export async function mergePathIntoComposerDraftAfterSyncLoad(
  sessionId: string,
  relPath: string,
  kind: 'file' | 'dir' = 'file',
  deviceId?: string,
  shouldContinue?: () => boolean,
): Promise<string | null> {
  const authOwner = getMobileAuthOwner();
  if (
    deviceId
    && isComposerDraftResidentSync(sessionId)
    && !isSyncedComposerDraftObserved(deviceId, sessionId)
    && !readSyncedComposerDraftSync(deviceId, sessionId)
  ) {
    try {
      await readSyncedComposerDraft(deviceId, sessionId);
    } catch {
    }
  }
  if (!isMobileAuthOwnerCurrent(authOwner)) return null;
  if (shouldContinue && !shouldContinue()) return null;
  return mergePathIntoComposerDraft(sessionId, relPath, kind, deviceId);
}

export { base64ToUint8Array, decodeGzipBase64Text } from '@/utils/gzipBase64';
