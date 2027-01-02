import { File } from 'expo-file-system';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { errorText, sanitizeDiagnosticText } from '@/debug/fileDiagnostics';
import { nativeFileSave, safeSaveFileName, type NativeFileSaveOutcome } from './nativeFileSave';
import { downloadRemoteMediaShareTemp } from './remoteMediaDiskCacheExpo';

const INLINE_IMAGE_URL = /^data:image\/[\w.+-]+(?:;[^,]*)?;base64,/i;

export function removeShareTempFile(uri: string | null) {
  if (!uri) return;
  try {
    const file = new File(uri);
    const parent = file.parentDirectory;
    if (file.exists) file.delete();
    if (parent && parent.name !== 'remote-media-share' && parent.exists && parent.list().length === 0) {
      parent.delete();
    }
  } catch (error) {
    mobileDebugLog('debug', 'files', 'save temp cleanup failed', {
      error: sanitizeDiagnosticText(errorText(error)),
    });
  }
}

export async function saveMediaUrlToPhone(
  url: string,
  mimeType: string | undefined,
  fileName: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<NativeFileSaveOutcome> {
  const saveMethod = nativeFileSave();
  if (!saveMethod) throw new Error('FILE_SAVE_UNAVAILABLE');
  if (signal.aborted) return 'cancelled';
  const owner = getMobileAuthOwner();
  const checkOwner = () => {
    if (owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('FILE_SAVE_CANCELLED');
  };
  checkOwner();
  if (INLINE_IMAGE_URL.test(url)) {
    const { savePreviewImage } = await import('./savePreviewImage');
    if (signal.aborted) return 'cancelled';
    checkOwner();
    const saved = await savePreviewImage(url, mimeType, fileName);
    if (signal.aborted) return 'cancelled';
    checkOwner();
    return saved ? 'saved' : 'cancelled';
  }
  const name = safeSaveFileName(fileName);
  const mime = mimeType?.trim() || 'application/octet-stream';
  let localUri: string | null = null;
  try {
    localUri = await downloadRemoteMediaShareTemp(url, mime, name, signal);
    if (signal.aborted) return 'cancelled';
    if (!localUri) throw new Error('FILE_DOWNLOAD_FAILED');
    checkOwner();
    const outcome = await saveMethod(localUri, name, mime);
    if (outcome !== 'saved' && outcome !== 'cancelled') throw new Error('FILE_SAVE_FAILED');
    return outcome;
  } finally {
    removeShareTempFile(localUri);
  }
}
