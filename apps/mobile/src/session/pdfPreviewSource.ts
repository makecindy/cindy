import { retainRemoteFilePreview } from "@/session/remoteMediaDiskCacheExpo";
import { withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';

export async function preparePdfPreviewSource(url: string,
  signal?: AbortSignal,
): Promise<{ uri: string; release(): void }> {
  if (!/^(https?:\/\/|file:\/\/)/i.test(url) && !url.startsWith('data:application/pdf;base64,'))
    throw new Error('INVALID_PDF_URL');
  if (/^https?:\/\//i.test(url)) {
    let tooLarge = false;
    const retained: { current: { uri: string; release(): void } | null } = {
      current: null,
    };
    const effectiveSignal = signal ?? new AbortController().signal;
    const source = await withDownloadedRemoteMediaFile(
      url,
      "application/pdf",
      30 * 1024 * 1024,
      async (file) => {
        const next = await retainRemoteFilePreview(
          file.uri,
          "application/pdf",
          "preview.pdf",
        );
        if (effectiveSignal.aborted) {
          next.release();
          return null;
        }
        retained.current = next;
        return next;
      },
      effectiveSignal,
      () => {
        tooLarge = true;
      },
    );
    if (!source) {
      retained.current?.release();
      throw new Error(
        tooLarge
          ? "PDF_TOO_LARGE"
          : effectiveSignal.aborted
            ? "ABORTED"
            : "PDF_DOWNLOAD_FAILED",
      );
    }
    if (effectiveSignal.aborted) {
      source.release();
      throw new Error("ABORTED");
    }
    return source;
  }
  const source = await retainRemoteFilePreview(url, 'application/pdf', 'preview.pdf');
  if (signal?.aborted) {
    source.release();
    throw new Error('ABORTED');
  }
  return source;
}
