import {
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
  type ComposerDocument,
} from '@/session/composerDocument';
import { serializeAtResource } from '@/session/composerPalette';
import { imageMimeFromUrl } from '@/session/remoteMediaDiskCache';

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

interface FileDraftTarget {
  accountGeneration: number;
  sessionId: string;
  deviceId: string;
}

type FileDraftPath = { relPath: string; type: 'file' | 'dir' };
const pendingPaths = new Map<string, FileDraftTarget & FileDraftPath>();
let pathSequence = 0;

export function queueFileBrowserPath(target: FileDraftTarget, path: FileDraftPath) {
  const focusComposerRequestKey = `file-${Date.now()}-${++pathSequence}`;
  pendingPaths.set(focusComposerRequestKey, { ...target, ...path });
  if (pendingPaths.size > 32) pendingPaths.delete(pendingPaths.keys().next().value!);
  return { sessionId: target.sessionId, deviceId: target.deviceId, focusComposerRequestKey };
}

export function takeFileBrowserPath(
  requestKey: string,
  target: FileDraftTarget,
  document: ComposerDocument,
): ComposerDocument | null {
  const path = pendingPaths.get(requestKey);
  if (!path || path.accountGeneration !== target.accountGeneration
    || path.sessionId !== target.sessionId || path.deviceId !== target.deviceId) return null;
  pendingPaths.delete(requestKey);
  const existing = composerDocumentProjectedText(document);
  return existing.includes(serializeAtResource(path)) ? null : appendPath(document, existing, path);
}

function appendPath(document: ComposerDocument, existing: string, path: FileDraftPath): ComposerDocument {
  const separated = existing.length > 0 && !existing.endsWith(' ') && !existing.endsWith('\n')
    ? appendComposerNode(document, { type: 'text', text: ' ' })
    : document;
  const withMention = appendComposerNode(separated, mentionComposerNode(path));
  return appendComposerNode(withMention, { type: 'text', text: ' ' });
}

export function mergePathIntoComposerDraft(
  sessionId: string,
  relPath: string,
  kind: 'file' | 'dir' = 'file',
): string {
  const existing = readComposerDraftSync(sessionId) ?? '';
  const token = serializeAtResource({ type: kind, relPath });
  if (existing.includes(token)) return existing;
  const currentDocument = readComposerDocumentDraftSync(sessionId) ?? textComposerDocument(existing);
  const mergedDocument = appendPath(currentDocument, existing, { relPath, type: kind });
  const merged = composerDocumentProjectedText(mergedDocument);
  saveComposerDocumentDraft(sessionId, mergedDocument);
  saveComposerDraft(sessionId, merged);
  return merged;
}

export { base64ToUint8Array, decodeGzipBase64Text } from '@/utils/gzipBase64';
