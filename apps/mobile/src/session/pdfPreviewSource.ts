import { withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';

export async function preparePdfPreviewSource(
  url: string,
  signal?: AbortSignal,
): Promise<{ uri: string; release(): void }> {
  if (!/^(https?:\/\/|file:\/\/)/i.test(url) && !url.startsWith('data:application/pdf;base64,'))
    throw new Error('INVALID_PDF_URL');
  if (signal?.aborted) throw new Error('ABORTED');
  const lifetime = new AbortController();
  const uri = await withDownloadedRemoteMediaFile(
    url,
    'application/pdf',
    undefined,
    async file => file.uri,
    signal ?? lifetime.signal,
    undefined,
    { retainUntil: () => lifetime.signal },
  );
  if (!uri || signal?.aborted) {
    lifetime.abort();
    throw new Error(signal?.aborted ? 'ABORTED' : 'PDF_DOWNLOAD_FAILED');
  }
  return { uri, release: () => lifetime.abort() };
}
